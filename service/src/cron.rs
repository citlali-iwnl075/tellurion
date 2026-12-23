//! Scheduled cron jobs (S104; design: `research/cron-design.md`).
//!
//! - Five-field expressions (`minute hour day-of-month month day-of-week`) are parsed here
//!   with a hand-written parser (the only added dependency is `chrono`).
//! - `next_after_in` computes the next firing time on a time zone's wall clock: a local
//!   time skipped by a DST jump never fires, and a local time repeated by a DST jump
//!   fires only at its first (earliest) instant.
//! - `spawn` runs one serial timer loop (default tick 15 s). It is started from the
//!   `--dispatch` branch in `main`; `--demo` can replace the clock with the contents of
//!   `TELLURION_CRON_NOW_FILE` (integer Unix milliseconds) and the tick interval with
//!   `TELLURION_CRON_TICK_MS` so end-to-end tests never sleep.
//! - Firing inserts a message authored by the owner with `kind='cron'` and routes it
//!   through the normal activity path. The message `request_id`
//!   (`cron:<job_id>:<scheduled_ms>`) makes a fire idempotent.

pub(crate) mod brief;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::{DateTime, Datelike, Local, MappedLocalTime, NaiveDate, TimeZone, Timelike};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::commands::Change;
use crate::db::Db;
use crate::wire::{
    CreateCronJob, CronDeleted, CronJob, CronJobs, CronRun, DeleteCronJob, PatchCronJob, RunCronJob,
};
use crate::{Error, Result};

/// Default timer interval of the dispatch loop.
const TICK_MS: u64 = 15_000;
/// At most this many due jobs are handled in one tick.
const MAX_PER_TICK: i64 = 20;
/// A job may miss its time by up to `max(60 s, tick interval)` and still fire normally.
const MIN_GRACE_MS: i64 = 60_000;
/// `run_once` catches up only when the missed time is at most 24 hours ago.
const MAX_CATCHUP_MS: i64 = 24 * 60 * 60 * 1000;
/// Consecutive failed fires before a job disables itself.
const MAX_FAILS: i64 = 5;
const MAX_ERROR_CHARS: usize = 500;
const MAX_NAME_CHARS: usize = 80;
const MAX_EXPR_LEN: usize = 128;
const MAX_RECIPIENTS: usize = crate::peer_dispatch::MAX_CHAIN_ROUNDS as usize;
/// Storage errors are retried this many times within one tick (200 ms apart).
const RETRIES: u32 = 3;
const RETRY_DELAY_MS: u64 = 200;
/// How many days `next_after_in` scans ahead. A Feb-29 schedule can be 8 years apart
/// around a non-leap century year (2096 -> 2104), so 12 years is enough.
const MAX_DAYS: u32 = 366 * 12;

static DEMO: AtomicBool = AtomicBool::new(false);

/// `main` calls this once with the parsed `--demo` flag. The test hooks
/// (`TELLURION_CRON_NOW_FILE`, `TELLURION_CRON_TICK_MS`) only apply in demo mode.
pub fn set_demo(on: bool) {
    DEMO.store(on, Ordering::Relaxed);
}

fn demo_mode() -> bool {
    DEMO.load(Ordering::Relaxed)
}

fn clock_ms(demo: bool) -> i64 {
    if demo {
        if let Some(ms) = std::env::var_os("TELLURION_CRON_NOW_FILE")
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| text.trim().parse::<i64>().ok())
        {
            return ms;
        }
    }
    Local::now().timestamp_millis()
}

/// Current time for cron bookkeeping (Unix milliseconds).
pub fn now_ms() -> i64 {
    clock_ms(demo_mode())
}

fn tick_ms(demo: bool) -> u64 {
    if demo {
        if let Some(ms) = std::env::var("TELLURION_CRON_TICK_MS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
        {
            if ms >= 5 {
                return ms.min(3_600_000);
            }
        }
    }
    TICK_MS
}

// ---------------------------------------------------------------------------
// Five-field cron expressions
// ---------------------------------------------------------------------------

const MONTH_NAMES: &[(&str, u32)] = &[
    ("JAN", 1),
    ("FEB", 2),
    ("MAR", 3),
    ("APR", 4),
    ("MAY", 5),
    ("JUN", 6),
    ("JUL", 7),
    ("AUG", 8),
    ("SEP", 9),
    ("OCT", 10),
    ("NOV", 11),
    ("DEC", 12),
];

const DOW_NAMES: &[(&str, u32)] = &[
    ("SUN", 0),
    ("MON", 1),
    ("TUE", 2),
    ("WED", 3),
    ("THU", 4),
    ("FRI", 5),
    ("SAT", 6),
];

/// A parsed five-field cron expression (`minute hour day-of-month month day-of-week`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Schedule {
    minutes: u64,
    hours: u64,
    doms: u64,
    months: u64,
    dows: u64,
    dom_star: bool,
    dow_star: bool,
}

/// Collapse whitespace and upper-case ASCII letters. Exactly five fields; at most 128
/// bytes. `L`, `W`, `#`, `?`, `@daily` and anything else are rejected by `parse`.
pub fn normalize(raw: &str) -> Result<String> {
    if raw.len() > MAX_EXPR_LEN {
        return Err(Error::Invalid);
    }
    let fields: Vec<String> = raw
        .split_whitespace()
        .map(|field| field.to_ascii_uppercase())
        .collect();
    if fields.len() != 5 {
        return Err(Error::Invalid);
    }
    let expr = fields.join(" ");
    if expr.is_empty() || expr.len() > MAX_EXPR_LEN {
        return Err(Error::Invalid);
    }
    Ok(expr)
}

/// Parse and normalize a five-field expression.
pub fn parse(raw: &str) -> Result<Schedule> {
    let expr = normalize(raw)?;
    let fields: Vec<&str> = expr.split(' ').collect();
    let minutes = field_mask(fields[0], 0, 59, &[], false)?;
    let hours = field_mask(fields[1], 0, 23, &[], false)?;
    let doms = field_mask(fields[2], 1, 31, &[], false)?;
    let months = field_mask(fields[3], 1, 12, MONTH_NAMES, false)?;
    let dows = field_mask(fields[4], 0, 7, DOW_NAMES, true)?;
    Ok(Schedule {
        minutes,
        hours,
        doms,
        months,
        dows,
        dom_star: fields[2].starts_with('*'),
        dow_star: fields[4].starts_with('*'),
    })
}

fn field_mask(field: &str, min: u32, max: u32, names: &[(&str, u32)], dow: bool) -> Result<u64> {
    if field.is_empty() {
        return Err(Error::Invalid);
    }
    let mut mask = 0u64;
    for item in field.split(',') {
        if item.is_empty() {
            return Err(Error::Invalid);
        }
        let (base, step) = match item.split_once('/') {
            Some((base, step)) => {
                if base.is_empty() || step.is_empty() || step.contains('/') {
                    return Err(Error::Invalid);
                }
                (base, Some(step_value(step, max)?))
            }
            None => (item, None),
        };
        if base == "*" {
            add_range(&mut mask, min, max, step.unwrap_or(1), dow);
        } else if base.contains('*') {
            return Err(Error::Invalid);
        } else if let Some((lo, hi)) = base.split_once('-') {
            if lo.is_empty() || hi.is_empty() || hi.contains('-') {
                return Err(Error::Invalid);
            }
            let lo = field_value(lo, min, max, names)?;
            let hi = field_value(hi, min, max, names)?;
            if lo > hi {
                return Err(Error::Invalid);
            }
            add_range(&mut mask, lo, hi, step.unwrap_or(1), dow);
        } else {
            let value = field_value(base, min, max, names)?;
            match step {
                None => set_bit(&mut mask, value, dow),
                // `a/n`: from `a` to the end of the range, like Vixie cron.
                Some(step) => add_range(&mut mask, value, max, step, dow),
            }
        }
    }
    if mask == 0 {
        return Err(Error::Invalid);
    }
    Ok(mask)
}

fn field_value(token: &str, min: u32, max: u32, names: &[(&str, u32)]) -> Result<u32> {
    if token.is_empty() || token.len() > 16 {
        return Err(Error::Invalid);
    }
    if token.bytes().all(|b| b.is_ascii_digit()) {
        let value: u32 = token.parse().map_err(|_| Error::Invalid)?;
        if value < min || value > max {
            return Err(Error::Invalid);
        }
        return Ok(value);
    }
    for (name, value) in names {
        if *name == token {
            if *value < min || *value > max {
                return Err(Error::Invalid);
            }
            return Ok(*value);
        }
    }
    Err(Error::Invalid)
}

fn step_value(token: &str, max: u32) -> Result<u32> {
    if token.is_empty() || token.len() > 9 || !token.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Invalid);
    }
    let step: u32 = token.parse().map_err(|_| Error::Invalid)?;
    if step == 0 || step > max {
        return Err(Error::Invalid);
    }
    Ok(step)
}

fn add_range(mask: &mut u64, lo: u32, hi: u32, step: u32, dow: bool) {
    let mut value = lo;
    loop {
        set_bit(mask, value, dow);
        match value.checked_add(step) {
            Some(next) if next <= hi => value = next,
            _ => break,
        }
    }
}

fn set_bit(mask: &mut u64, value: u32, dow: bool) {
    let bit = if dow { value % 7 } else { value };
    *mask |= 1u64 << bit;
}

fn bit(mask: u64, value: u32) -> bool {
    (mask >> value) & 1 == 1
}

impl Schedule {
    /// Vixie rule: when neither day field is `*`, day-of-month and day-of-week are
    /// OR-ed; when either one starts with `*`, they are AND-ed with the (full) other.
    fn matches_date(&self, date: &NaiveDate) -> bool {
        if !bit(self.months, date.month()) {
            return false;
        }
        let dom = bit(self.doms, date.day());
        let dow = bit(self.dows, date.weekday().num_days_from_sunday());
        if self.dom_star || self.dow_star {
            dom && dow
        } else {
            dom || dow
        }
    }
}

/// The first instant strictly after `now_ms` (Unix milliseconds) at which `sched` matches,
/// evaluated on `tz`'s wall clock.
///
/// DST rules: a local time skipped by a jump returns no instant for that day (so it never
/// fires), and a local time repeated by a jump yields only its earliest instant (so it
/// fires once, not twice).
pub fn next_after_in<Tz: TimeZone>(sched: &Schedule, now_ms: i64, tz: &Tz) -> Option<i64> {
    let now_local: DateTime<Tz> = match tz.timestamp_millis_opt(now_ms) {
        MappedLocalTime::Single(dt) => dt,
        MappedLocalTime::Ambiguous(dt, _) => dt,
        MappedLocalTime::None => return None,
    };
    // Start at the local minute after "now": the result is strictly after `now_ms`.
    let wall = now_local.naive_local();
    let mut date = wall.date();
    let mut minute_of_day = wall.hour() * 60 + wall.minute() + 1;
    if minute_of_day >= 24 * 60 {
        date = date.succ_opt()?;
        minute_of_day = 0;
    }
    for _ in 0..MAX_DAYS {
        if sched.matches_date(&date) {
            let mut m = minute_of_day;
            while m < 24 * 60 {
                let (hour, minute) = (m / 60, m % 60);
                if bit(sched.hours, hour) && bit(sched.minutes, minute) {
                    if let Some(local) = date.and_hms_opt(hour, minute, 0) {
                        match tz.from_local_datetime(&local) {
                            // Skipped by a DST jump: that minute never fires.
                            MappedLocalTime::None => {}
                            MappedLocalTime::Single(dt) => {
                                let ms = dt.timestamp_millis();
                                if ms > now_ms {
                                    return Some(ms);
                                }
                            }
                            // Repeated by a DST jump: only the first occurrence fires.
                            MappedLocalTime::Ambiguous(first, _) => {
                                let ms = first.timestamp_millis();
                                if ms > now_ms {
                                    return Some(ms);
                                }
                            }
                        }
                    }
                }
                m += 1;
            }
        }
        date = date.succ_opt()?;
        minute_of_day = 0;
    }
    None
}

/// Normalize + parse + validate that the expression can fire again after `now_ms`
/// (local time zone). Returns `(normalized expr, schedule, next_ms)`; INVALID when the
/// expression is malformed or never fires (e.g. `0 0 30 2 *`).
pub fn compile(raw: &str, now_ms: i64) -> Result<(String, Schedule, i64)> {
    let expr = normalize(raw)?;
    let sched = parse(&expr)?;
    let next = next_after_in(&sched, now_ms, &Local).ok_or(Error::Invalid)?;
    Ok((expr, sched, next))
}

/// Respect the schedule's own local timezone/DST rules. Even run_once jobs
/// must skip all due slots preceding the user's explicit resume.
pub(crate) fn resume_team(tx: &Connection, team: &str, now: i64) -> Result<()> {
    let mut stmt = tx.prepare(
        "SELECT j.id,j.expr FROM cron_job j JOIN channel c ON c.id=j.channel_id
        WHERE c.team_id=?1 AND j.enabled=1 AND j.next_run_at<=?2",
    )?;
    let jobs = stmt
        .query_map(params![team, now], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, expr) in jobs {
        tx.execute(
            "UPDATE cron_job SET next_run_at=?1,updated_at=?2 WHERE id=?3",
            params![next_for(&expr, now)?, now, id],
        )?;
    }
    brief::skip_elapsed(tx, team, now)
}

fn next_for(expr: &str, now_ms: i64) -> Result<i64> {
    let sched = parse(expr)?;
    next_after_in(&sched, now_ms, &Local).ok_or(Error::Invalid)
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const JOB_COLS: &str = "id,name,expr,channel_id,recipient_ids,text,enabled,on_missed,created_at,\
     updated_at,next_run_at,last_run_at,last_status,last_error,last_run_id,run_count,fail_count";

#[derive(Clone, Debug)]
struct Job {
    id: String,
    name: String,
    expr: String,
    channel_id: String,
    recipient_ids: Option<Vec<String>>,
    text: String,
    enabled: bool,
    on_missed: String,
    created_at: i64,
    updated_at: i64,
    next_run_at: i64,
    last_run_at: Option<i64>,
    last_status: Option<String>,
    last_error: String,
    last_run_id: Option<String>,
    run_count: i64,
    fail_count: i64,
}

fn job_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Job> {
    let recipient_raw: Option<String> = row.get(4)?;
    let recipient_ids = match recipient_raw {
        Some(raw) => Some(
            serde_json::from_str::<Vec<String>>(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?,
        ),
        None => None,
    };
    Ok(Job {
        id: row.get(0)?,
        name: row.get(1)?,
        expr: row.get(2)?,
        channel_id: row.get(3)?,
        recipient_ids,
        text: row.get(5)?,
        enabled: row.get::<_, i64>(6)? != 0,
        on_missed: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        next_run_at: row.get(10)?,
        last_run_at: row.get(11)?,
        last_status: row.get(12)?,
        last_error: row.get(13)?,
        last_run_id: row.get(14)?,
        run_count: row.get(15)?,
        fail_count: row.get(16)?,
    })
}

fn load_job(db: &Connection, id: &str) -> Result<Option<Job>> {
    let sql = format!("SELECT {JOB_COLS} FROM cron_job WHERE id=?1");
    Ok(db.query_row(&sql, [id], job_from_row).optional()?)
}

fn job_to_wire(job: &Job) -> CronJob {
    CronJob {
        id: job.id.clone(),
        name: job.name.clone(),
        expr: job.expr.clone(),
        channel_id: job.channel_id.clone(),
        recipient_ids: job.recipient_ids.clone(),
        text: job.text.clone(),
        enabled: job.enabled,
        on_missed: job.on_missed.clone(),
        next_run_at: job.next_run_at,
        last_run_at: job.last_run_at,
        last_status: job.last_status.clone(),
        last_error: job.last_error.clone(),
        last_run_id: job.last_run_id.clone(),
        run_count: job.run_count,
        created_at: job.created_at,
        updated_at: job.updated_at,
    }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn check_name(raw: &str) -> Result<String> {
    let name = raw.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(|c| c.is_control())
    {
        return Err(Error::Invalid);
    }
    Ok(name.to_string())
}

fn check_text(raw: &str) -> Result<String> {
    if raw.trim().is_empty() || raw.len() > crate::db::MAX_TEXT || raw.contains('\0') {
        return Err(Error::Invalid);
    }
    Ok(raw.to_string())
}

fn check_on_missed(raw: &str) -> Result<String> {
    match raw {
        "skip" | "run_once" => Ok(raw.to_string()),
        _ => Err(Error::Invalid),
    }
}

/// `channel_id` must exist. A direct channel takes no `recipient_ids`; a team channel
/// needs 1..=64 distinct active members of its team. Finally the same dispatch checks as
/// a normal send (team/model overrides) must pass.
fn check_target(tx: &Connection, channel_id: &str, recipients: Option<&[String]>) -> Result<()> {
    let channel: Option<(Option<String>, Option<String>, String)> = tx
        .query_row(
            "SELECT team_id, partner_id, kind FROM live_channel WHERE id=?1",
            [channel_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((team_id, partner_id, kind)) = channel else {
        return Err(Error::Missing);
    };
    if kind == "direct" || partner_id.is_some() {
        if recipients.is_some() {
            return Err(Error::Invalid);
        }
        crate::partners::check_dispatch(tx, channel_id, None)?;
        return Ok(());
    }
    let team_id = team_id.ok_or(Error::Invalid)?;
    // S110: on a team channel `None` (and `Some([])`, the request spelling for "everyone")
    // means every partner who is an active member when the job fires. Validate overrides
    // against today's active members; an empty team still saves and then fails at fire
    // time with "no active recipients".
    let ids = recipients.filter(|ids| !ids.is_empty());
    let targets: Vec<String> = match ids {
        Some(ids) => {
            let mut seen: HashSet<&str> = HashSet::new();
            for partner in ids {
                if partner.is_empty() || !seen.insert(partner.as_str()) {
                    return Err(Error::Invalid);
                }
                let active: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM active_member WHERE team_id=?1 AND partner_id=?2",
                        params![team_id, partner],
                        |row| row.get(0),
                    )
                    .optional()?;
                if active.is_none() {
                    return Err(Error::Invalid);
                }
            }
            ids.to_vec()
        }
        None => active_team_members(tx, &team_id)?,
    };
    if targets.len() > MAX_RECIPIENTS {
        return Err(Error::Invalid);
    }
    crate::partners::check_dispatch(tx, channel_id, Some(&targets))?;
    Ok(())
}

/// Active members of `team_id` in a stable order (used by team "everyone" cron jobs).
fn active_team_members(tx: &Connection, team_id: &str) -> Result<Vec<String>> {
    let mut stmt =
        tx.prepare("SELECT partner_id FROM active_member WHERE team_id=?1 ORDER BY partner_id")?;
    let rows = stmt.query_map([team_id], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn truncate_chars(raw: &str, max: usize) -> String {
    if raw.chars().count() <= max {
        return raw.to_string();
    }
    let mut out: String = raw.chars().take(max).collect();
    out.pop();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// CRUD (idempotent through `cron_receipt`)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
enum Receipt {
    Create(CreateCronJob),
    Patch(String, PatchCronJob),
    Delete(String, DeleteCronJob),
    Run(String, RunCronJob),
}

fn receipt_lookup<T: for<'de> Deserialize<'de>>(
    tx: &Transaction<'_>,
    key: &str,
    hash: &[u8],
) -> Result<Option<T>> {
    crate::teams::check_retired(tx, "cron", key, hash)?;
    let found: Option<(Vec<u8>, String)> = tx
        .query_row(
            "SELECT digest, body FROM cron_receipt WHERE request_id=?1",
            [key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match found {
        None => Ok(None),
        Some((stored, body)) if stored == hash => serde_json::from_str(&body)
            .map(Some)
            .map_err(|_| Error::Storage),
        Some(_) => Err(Error::KeyReuse),
    }
}

fn receipt_save<T: Serialize>(
    tx: &Transaction<'_>,
    key: &str,
    hash: &[u8],
    value: &T,
) -> Result<()> {
    let body = serde_json::to_string(value).map_err(|_| Error::Storage)?;
    tx.execute(
        "INSERT INTO cron_receipt(request_id, digest, body) VALUES(?1, ?2, ?3)",
        params![key, hash, body],
    )?;
    Ok(())
}

fn list_jobs(conn: &mut Connection) -> Result<CronJobs> {
    let sql = format!("SELECT {JOB_COLS} FROM cron_job ORDER BY created_at, id");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], job_from_row)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(job_to_wire(&row?));
    }
    Ok(CronJobs { items })
}

fn create_job(conn: &mut Connection, req: &CreateCronJob) -> Result<CronJob> {
    let key = req.request_id.as_str();
    let hash = crate::teams::fingerprint(key, &Receipt::Create(req.clone()))?;
    let tx = conn.transaction()?;
    if let Some(job) = receipt_lookup::<CronJob>(&tx, key, &hash)? {
        return Ok(job);
    }
    let now = now_ms();
    let name = check_name(&req.name)?;
    let (expr, _, next_run_at) = compile(&req.expr, now)?;
    let text = check_text(&req.text)?;
    let on_missed = check_on_missed(req.on_missed.as_deref().unwrap_or("skip"))?;
    let enabled = req.enabled.unwrap_or(true);
    check_target(&tx, &req.channel_id, req.recipient_ids.as_deref())?;
    // S110: on a team channel `recipientIds: []` (or omitted) stores NULL = everyone,
    // resolved from `active_member` every time the job fires.
    let stored_ids = req
        .recipient_ids
        .as_ref()
        .filter(|ids| !ids.is_empty())
        .cloned();
    let recipient_json = match &stored_ids {
        Some(ids) => Some(serde_json::to_string(ids).map_err(|_| Error::Storage)?),
        None => None,
    };
    let job = Job {
        id: Uuid::new_v4().to_string(),
        name,
        expr,
        channel_id: req.channel_id.clone(),
        recipient_ids: stored_ids,
        text,
        enabled,
        on_missed,
        created_at: now,
        updated_at: now,
        next_run_at,
        last_run_at: None,
        last_status: None,
        last_error: String::new(),
        last_run_id: None,
        run_count: 0,
        fail_count: 0,
    };
    tx.execute(
        "INSERT INTO cron_job(id,name,expr,channel_id,recipient_ids,text,enabled,on_missed,\
         created_at,updated_at,next_run_at,last_run_at,last_status,last_error,last_run_id,\
         run_count,fail_count) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,NULL,NULL,'',NULL,0,0)",
        params![
            job.id,
            job.name,
            job.expr,
            job.channel_id,
            recipient_json,
            job.text,
            job.enabled,
            job.on_missed,
            job.created_at,
            job.updated_at,
            job.next_run_at,
        ],
    )?;
    let wire = job_to_wire(&job);
    receipt_save(&tx, key, &hash, &wire)?;
    tx.commit()?;
    Ok(wire)
}

fn patch_job(conn: &mut Connection, id: &str, req: &PatchCronJob) -> Result<CronJob> {
    let key = req.request_id.as_str();
    let hash = crate::teams::fingerprint(key, &Receipt::Patch(id.to_string(), req.clone()))?;
    let tx = conn.transaction()?;
    if let Some(job) = receipt_lookup::<CronJob>(&tx, key, &hash)? {
        return Ok(job);
    }
    let Some(mut job) = load_job(&tx, id)? else {
        return Err(Error::Missing);
    };
    if job.updated_at != req.expected_updated_at {
        return Err(Error::Revision);
    }
    // Make sure the revision always moves forward, even for two patches in the same
    // millisecond (the UI uses `expectedUpdatedAt` for optimistic concurrency).
    let now = now_ms().max(job.updated_at + 1);
    if req.name.is_none()
        && req.expr.is_none()
        && req.channel_id.is_none()
        && req.recipient_ids.is_none()
        && req.text.is_none()
        && req.enabled.is_none()
        && req.on_missed.is_none()
    {
        return Err(Error::Invalid);
    }
    let old_enabled = job.enabled;
    let mut expr_changed = false;
    if let Some(name) = &req.name {
        job.name = check_name(name)?;
    }
    if let Some(expr) = &req.expr {
        let (normalized, _, next) = compile(expr, now)?;
        job.expr = normalized;
        job.next_run_at = next;
        expr_changed = true;
    }
    if let Some(text) = &req.text {
        job.text = check_text(text)?;
    }
    if let Some(on_missed) = &req.on_missed {
        job.on_missed = check_on_missed(on_missed)?;
    }
    if let Some(enabled) = req.enabled {
        job.enabled = enabled;
    }
    let enabled_now = job.enabled && !old_enabled;
    if enabled_now {
        // Re-enabling starts a fresh count and a fresh schedule.
        job.fail_count = 0;
    }
    let channel_changed = req
        .channel_id
        .as_deref()
        .is_some_and(|channel| channel != job.channel_id);
    if let Some(channel) = &req.channel_id {
        job.channel_id = channel.clone();
    }
    if channel_changed || req.recipient_ids.is_some() {
        let kind: Option<String> = tx
            .query_row(
                "SELECT kind FROM channel WHERE id=?1",
                [&job.channel_id],
                |row| row.get(0),
            )
            .optional()?;
        let kind = kind.ok_or(Error::Missing)?;
        let next_ids: Option<Vec<String>> = if kind == "direct" {
            if req.recipient_ids.is_some() {
                return Err(Error::Invalid);
            }
            None
        } else {
            match &req.recipient_ids {
                // S110: PATCH `recipientIds: []` switches a team job back to "every
                // active member" (stored as NULL); `None` still means "no change".
                Some(ids) if ids.is_empty() => None,
                Some(ids) => Some(ids.clone()),
                None => job.recipient_ids.clone(),
            }
        };
        check_target(&tx, &job.channel_id, next_ids.as_deref())?;
        job.recipient_ids = next_ids;
    }
    if expr_changed || enabled_now {
        job.next_run_at = next_for(&job.expr, now)?;
    }
    job.updated_at = now;
    let wire = job_to_wire(&job);
    let recipient_json = match &job.recipient_ids {
        Some(ids) => Some(serde_json::to_string(ids).map_err(|_| Error::Storage)?),
        None => None,
    };
    tx.execute(
        "UPDATE cron_job SET name=?1, expr=?2, channel_id=?3, recipient_ids=?4, text=?5, \
         enabled=?6, on_missed=?7, updated_at=?8, next_run_at=?9, fail_count=?10 WHERE id=?11",
        params![
            job.name,
            job.expr,
            job.channel_id,
            recipient_json,
            job.text,
            job.enabled,
            job.on_missed,
            job.updated_at,
            job.next_run_at,
            job.fail_count,
            job.id,
        ],
    )?;
    receipt_save(&tx, key, &hash, &wire)?;
    tx.commit()?;
    Ok(wire)
}

fn delete_job(conn: &mut Connection, id: &str, req: &DeleteCronJob) -> Result<CronDeleted> {
    let key = req.request_id.as_str();
    let hash = crate::teams::fingerprint(key, &Receipt::Delete(id.to_string(), req.clone()))?;
    let tx = conn.transaction()?;
    if let Some(done) = receipt_lookup::<CronDeleted>(&tx, key, &hash)? {
        return Ok(done);
    }
    let removed = tx.execute("DELETE FROM cron_job WHERE id=?1", [id])?;
    if removed == 0 {
        return Err(Error::Missing);
    }
    let out = CronDeleted { id: id.to_string() };
    receipt_save(&tx, key, &hash, &out)?;
    tx.commit()?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Firing
// ---------------------------------------------------------------------------

enum DeliverError {
    /// The target cannot receive the message (channel gone, no active recipients).
    /// Counts as a cron failure and disables the job after five in a row.
    Rejected(String),
    /// Database / queue trouble; the caller retries within the same tick.
    Storage(Error),
}

/// Send one message for `job` inside the caller's transaction. Returns the message id and
/// whether this call inserted it (`false`: the same `message_key` was already inserted).
fn deliver(
    tx: &Transaction<'_>,
    job: &Job,
    message_key: &str,
    now: i64,
) -> std::result::Result<(String, bool), DeliverError> {
    // Idempotent: a previous attempt with the same request_id already inserted the message.
    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM message WHERE request_id=?1",
            [message_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| DeliverError::Storage(e.into()))?;
    if let Some(id) = existing {
        return Ok((id, false));
    }

    // Resolve the target against the current channel state.
    let channel: Option<(Option<String>, Option<String>, String)> = tx
        .query_row(
            "SELECT team_id, partner_id, kind FROM live_channel WHERE id=?1",
            [&job.channel_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| DeliverError::Storage(e.into()))?;
    let Some((team_id, partner_id, kind)) = channel else {
        return Err(DeliverError::Rejected(
            "channel no longer exists".to_string(),
        ));
    };
    let route_ids: Option<Vec<String>> = if kind == "direct" || partner_id.is_some() {
        let Some(partner) = partner_id else {
            return Err(DeliverError::Rejected("channel has no partner".to_string()));
        };
        let team = team_id.unwrap_or_default();
        let active: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM active_member WHERE team_id=?1 AND partner_id=?2",
                params![team, partner],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| DeliverError::Storage(e.into()))?;
        if active.is_none() {
            return Err(DeliverError::Rejected("no active recipients".to_string()));
        }
        None
    } else {
        let Some(team) = team_id else {
            return Err(DeliverError::Rejected(
                "team channel has no team".to_string(),
            ));
        };
        let mut keep: Vec<String> = Vec::new();
        if let Some(ids) = job.recipient_ids.as_deref() {
            for partner in ids {
                let active: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM active_member WHERE team_id=?1 AND partner_id=?2",
                        params![team, partner],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| DeliverError::Storage(e.into()))?;
                if active.is_some() {
                    keep.push(partner.clone());
                }
            }
        } else {
            // S110: `recipient_ids` NULL on a team channel = everyone who is an active
            // member right now.
            keep = active_team_members(tx, &team).map_err(DeliverError::Storage)?;
        }
        // Recheck both older explicit lists and growing teams before writing anything.
        if keep.len() > MAX_RECIPIENTS {
            return Err(DeliverError::Rejected(format!(
                "team has {} recipients (max {MAX_RECIPIENTS})",
                keep.len()
            )));
        }
        if keep.is_empty() {
            return Err(DeliverError::Rejected("no active recipients".to_string()));
        }
        Some(keep)
    };

    // Insert the message as the owner with kind='cron', exactly like a normal send.
    let message_id = Uuid::new_v4().to_string();
    let digest = Sha256::digest(message_key.as_bytes()).to_vec();
    Change::Message(&job.channel_id, &message_id)
        .append(tx, now, Some((message_key, &digest)))
        .map_err(DeliverError::Storage)?;
    let inserted = tx
        .execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,\
             device_id,text,created_at,reply_to,kind) \
             SELECT ?1,c.id,c.channel_seq,?2,p.id,p.name,p.avatar,'desktop',?3,?4,NULL,'cron' \
             FROM channel c,profile p WHERE c.id=?5 AND p.id='owner'",
            params![message_id, message_key, job.text, now, job.channel_id],
        )
        .map_err(|e| DeliverError::Storage(e.into()))?;
    if inserted != 1 {
        return Err(DeliverError::Rejected(
            "channel no longer exists".to_string(),
        ));
    }
    crate::activity::route(tx, &job.channel_id, &message_id, route_ids.as_deref(), now)
        .map_err(DeliverError::Storage)?;
    // S223: a scheduled task opens its own fresh dispatch chain.
    let _ = crate::peer_dispatch::open_chain_for_message_tx(tx, &job.channel_id, &message_id, now)
        .map_err(DeliverError::Storage)?;
    Ok((message_id, true))
}

fn mark_ok(
    tx: &Transaction<'_>,
    job: &Job,
    message_id: &str,
    inserted: bool,
    now: i64,
) -> Result<()> {
    let next = next_for(&job.expr, now)?;
    if inserted {
        tx.execute(
            "UPDATE cron_job SET last_run_at=?1, last_status='ok', last_error='', last_run_id=?2, \
             run_count=run_count+1, fail_count=0, next_run_at=?3, updated_at=?4 WHERE id=?5",
            params![now, message_id, next, now, job.id],
        )?;
    } else {
        // The message was already there; only move the schedule forward.
        tx.execute(
            "UPDATE cron_job SET next_run_at=?1, updated_at=?2 WHERE id=?3",
            params![next, now, job.id],
        )?;
    }
    Ok(())
}

fn mark_error(tx: &Transaction<'_>, job: &Job, reason: &str, now: i64) -> Result<()> {
    let fails = job.fail_count + 1;
    let mut message = truncate_chars(reason.trim(), MAX_ERROR_CHARS);
    if message.is_empty() {
        message = "fire failed".to_string();
    }
    let mut enabled = true;
    if fails >= MAX_FAILS {
        enabled = false;
        let note = format!("auto-disabled after {MAX_FAILS} consecutive failures: {message}");
        message = truncate_chars(&note, MAX_ERROR_CHARS);
    }
    let next = next_for(&job.expr, now)?;
    tx.execute(
        "UPDATE cron_job SET last_status='error', last_error=?1, fail_count=?2, enabled=?3, \
         next_run_at=?4, updated_at=?5 WHERE id=?6",
        params![message, fails, enabled, next, now, job.id],
    )?;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// A message was sent (the id; or the already-existing one on a replay).
    Fired(String),
    /// Too late and `on_missed='skip'` (or `run_once` beyond 24 h): nothing was sent.
    Missed,
    /// The target could not receive the message (counts toward the five-failure limit).
    Failed,
    /// Not enabled or not due anymore.
    Skipped,
}

/// Handle one due job: fire it, mark it missed, or record a rejected target. Storage errors
/// propagate to the caller, which retries inside the same tick.
fn process_job(conn: &mut Connection, id: &str, now: i64, grace: i64) -> Result<Outcome> {
    let tx = conn.transaction()?;
    let Some(job) = load_job(&tx, id)? else {
        return Ok(Outcome::Skipped);
    };
    if !job.enabled
        || job.next_run_at > now
        || !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM live_channel WHERE id=?)",
            [&job.channel_id],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(Outcome::Skipped);
    }
    let late = now.saturating_sub(job.next_run_at);
    let missed = late > grace;
    if missed && !(job.on_missed == "run_once" && late <= MAX_CATCHUP_MS) {
        let next = next_for(&job.expr, now)?;
        tx.execute(
            "UPDATE cron_job SET last_status='missed', last_error='', next_run_at=?1, updated_at=?2 \
             WHERE id=?3",
            params![next, now, job.id],
        )?;
        tx.commit()?;
        return Ok(Outcome::Missed);
    }
    let message_key = format!("cron:{}:{}", job.id, job.next_run_at);
    match deliver(&tx, &job, &message_key, now) {
        Ok((message_id, inserted)) => {
            mark_ok(&tx, &job, &message_id, inserted, now)?;
            tx.commit()?;
            Ok(Outcome::Fired(message_id))
        }
        Err(DeliverError::Rejected(reason)) => {
            mark_error(&tx, &job, &reason, now)?;
            tx.commit()?;
            Ok(Outcome::Failed)
        }
        Err(DeliverError::Storage(e)) => Err(e),
    }
}

fn due_ids(conn: &mut Connection, now: i64) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT id FROM cron_job WHERE enabled=1 AND next_run_at<=?1 AND channel_id IN (SELECT id FROM live_channel) \
         ORDER BY next_run_at, id LIMIT ?2",
    )?;
    let ids = stmt
        .query_map(params![now, MAX_PER_TICK], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(ids)
}

/// One synchronous tick pass over due jobs: at most [`MAX_PER_TICK`] jobs, each in its own
/// transaction. Storage errors on one job are recorded as a failure and do not block the
/// rest. Exported for unit tests; the async loop in `spawn` calls the same core.
#[cfg_attr(not(test), allow(dead_code))]
pub fn tick(db: &mut Connection, now: i64, grace: i64) -> Result<Vec<Outcome>> {
    let ids = due_ids(db, now)?;
    let mut outcomes = Vec::with_capacity(ids.len());
    for id in ids {
        match process_job(db, &id, now, grace) {
            Ok(outcome) => outcomes.push(outcome),
            Err(e) => {
                let reason = format!("storage error: {e:?}");
                record_failure(db, &id, now, &reason)?;
                outcomes.push(Outcome::Failed);
            }
        }
    }
    Ok(outcomes)
}

fn record_failure(conn: &mut Connection, id: &str, now: i64, reason: &str) -> Result<()> {
    let tx = conn.transaction()?;
    if let Some(job) = load_job(&tx, id)? {
        if job.enabled && job.next_run_at <= now {
            mark_error(&tx, &job, reason, now)?;
        }
    }
    tx.commit()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// "Run now" (POST /v1/cron/jobs/{id}/run)
// ---------------------------------------------------------------------------

fn run_job(conn: &mut Connection, id: &str, req: &RunCronJob) -> Result<CronRun> {
    let key = req.request_id.as_str();
    let hash = crate::teams::fingerprint(key, &Receipt::Run(id.to_string(), req.clone()))?;
    let tx = conn.transaction()?;
    if let Some(done) = receipt_lookup::<CronRun>(&tx, key, &hash)? {
        return Ok(done);
    }
    let now = now_ms();
    let Some(job) = load_job(&tx, id)? else {
        return Err(Error::Missing);
    };
    crate::db::require_live_channel(&tx, &job.channel_id)?;
    // Same fire path and idempotency as a scheduled run; `next_run_at` is left alone.
    let message_key = format!("cron:run:{}:{}", job.id, key);
    match deliver(&tx, &job, &message_key, now) {
        Ok((message_id, _inserted)) => {
            tx.execute(
                "UPDATE cron_job SET last_run_at=?1, last_status='ok', last_error='', \
                 last_run_id=?2, run_count=run_count+1, fail_count=0, updated_at=?1 WHERE id=?3",
                params![now, message_id, job.id],
            )?;
            let out = CronRun { message_id };
            receipt_save(&tx, key, &hash, &out)?;
            tx.commit()?;
            Ok(out)
        }
        Err(DeliverError::Rejected(reason)) => {
            let message = truncate_chars(reason.trim(), MAX_ERROR_CHARS);
            tx.execute(
                "UPDATE cron_job SET last_status='error', last_error=?1, updated_at=?2 WHERE id=?3",
                params![message, now, job.id],
            )?;
            tx.commit()?;
            Err(Error::Invalid)
        }
        Err(DeliverError::Storage(e)) => Err(e),
    }
}

// ---------------------------------------------------------------------------
// Timer loop
// ---------------------------------------------------------------------------

/// Start the serial cron timer. Called from the `--dispatch` branch of `main`.
pub fn spawn(db: Db, demo: bool) {
    let interval = Duration::from_millis(tick_ms(demo));
    let grace = MIN_GRACE_MS.max(interval.as_millis() as i64);
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(interval);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            // The first tick resolves immediately, so missed jobs are settled at startup.
            timer.tick().await;
            timer_tick(&db, demo, grace).await;
        }
    });
}

async fn timer_tick(db: &Db, demo: bool, grace: i64) {
    let now = clock_ms(demo);
    // S279: only enqueue the local calendar slot. The main process consumes
    // this separately so no provider call can block the cron / duty timer.
    let _ = db.mutate(move |conn| brief::schedule(conn, now)).await;
    let due = match db.call(move |conn| due_ids(conn, now)).await {
        Ok(ids) => ids,
        Err(_) => return,
    };
    for id in due {
        let mut retries = 0u32;
        loop {
            let job_id = id.clone();
            match db
                .mutate(move |conn| process_job(conn, &job_id, now, grace))
                .await
            {
                Ok(_) => break,
                Err(e) if matches!(e, Error::Storage | Error::Busy) && retries < RETRIES => {
                    retries += 1;
                    tokio::time::sleep(Duration::from_millis(RETRY_DELAY_MS)).await;
                }
                Err(e) => {
                    let reason = format!("storage error: {e:?}");
                    let job_id = id.clone();
                    let _ = db
                        .mutate(move |conn| record_failure(conn, &job_id, now, &reason))
                        .await;
                    break;
                }
            }
        }
    }
    // S236: periodic duty sweep (reset_due / waiting_limited trigger events). Idempotent and
    // deduped, so running it on every timer tick (15 s) is fine.
    let sweep_now = clock_ms(demo);
    let _ = db
        .mutate(move |conn| crate::duty::sweep_tx(conn, sweep_now))
        .await;
    let _ = db
        .mutate(move |conn| crate::goal_flow::retry_due_reviews(conn, sweep_now))
        .await;
}

// ---------------------------------------------------------------------------
// HTTP-facing wrappers
// ---------------------------------------------------------------------------

impl Db {
    pub async fn cron_list(&self) -> Result<CronJobs> {
        self.call(list_jobs).await
    }

    pub async fn cron_create(&self, req: CreateCronJob) -> Result<CronJob> {
        self.mutate(move |conn| create_job(conn, &req)).await
    }

    pub async fn cron_update(&self, id: &str, req: PatchCronJob) -> Result<CronJob> {
        let id = id.to_string();
        self.mutate(move |conn| patch_job(conn, &id, &req)).await
    }

    pub async fn cron_delete(&self, id: &str, req: DeleteCronJob) -> Result<CronDeleted> {
        let id = id.to_string();
        self.mutate(move |conn| delete_job(conn, &id, &req)).await
    }

    pub async fn cron_run(&self, id: &str, req: RunCronJob) -> Result<CronRun> {
        let id = id.to_string();
        self.mutate(move |conn| run_job(conn, &id, &req)).await
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    #[tokio::test]
    async fn quiet_channel_retries_review_on_timer_without_new_activity() {
        let dir = std::env::temp_dir().join(format!("tellurion-s258-{}", Uuid::new_v4()));
        let (db, stopped) = Db::open(&dir, true).unwrap();
        db.mutate(|conn| {
            conn.execute(
                "INSERT INTO task(id, channel_id, title, version, status, device_id, owner_id,
                                  created_at, updated_at, position, needs_review, review_state,
                                  fail_streak, retry_after)
                 VALUES('s258', 'general', '待重审', 1, 'in_progress', 'desktop', 'claude',
                        1, 1, 100, 1, 'waiting', 1, 1)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        // No chat, task change, run settlement or manual goal tick.
        let mut counts = Vec::new();
        for _ in 0..2 {
            timer_tick(&db, false, MIN_GRACE_MS).await;
            let count: (i64, i64) = db
                .call(|conn| {
                    Ok(conn.query_row(
                        "SELECT COUNT(*), COUNT(t.id) FROM run r
                         JOIN message m ON m.id=r.message_id
                         LEFT JOIN task t ON t.review_run_id=r.id AND t.id='s258'
                         WHERE r.kind='goal_review' AND m.channel_id='general'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )?)
                })
                .await
                .unwrap();
            counts.push(count);
        }
        db.stop().await;
        stopped.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(counts, [(1, 1), (1, 1)]);
    }

    fn test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        conn
    }

    fn utc_minute(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        FixedOffset::east_opt(0)
            .unwrap()
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .unwrap()
            .timestamp_millis()
    }

    fn local_ms(
        tz: &FixedOffset,
        year: i32,
        month: u32,
        day: u32,
        hour: u32,
        minute: u32,
        second: u32,
    ) -> i64 {
        tz.with_ymd_and_hms(year, month, day, hour, minute, second)
            .unwrap()
            .timestamp_millis()
    }

    fn next_in(expr: &str, now_ms: i64, tz: &FixedOffset) -> Option<i64> {
        let sched = parse(expr).unwrap();
        next_after_in(&sched, now_ms, tz)
    }

    #[test]
    fn parse_accepts_documented_forms() {
        for expr in [
            "* * * * *",
            "0 9 * * *",
            "*/15 * * * *",
            "0-30/5 8-18 * * 1-5",
            "0 0 1,15 * *",
            "0 0 * JAN-MAR *",
            "0 0 * * MON-FRI",
            "0 0 * * 0",
            "0 0 * * 7",
            "0 0 * * 1,2,3,4,5",
            "30 4 1,15 * 5",
            "5/15 * * * *",
            "0 0 29 2 *",
            "0 0 * dec *",
            "59 23 31 12 *",
            "0 0 31 1,3,5,7,8,10,12 *",
        ] {
            parse(expr).unwrap_or_else(|e| panic!("{expr} should parse: {e:?}"));
        }
    }

    #[test]
    fn normalize_collapses_whitespace_and_case() {
        assert_eq!(
            normalize("  0\t9  *  *  mon-fri ").unwrap(),
            "0 9 * * MON-FRI"
        );
        assert_eq!(normalize("0 0 * jan-mar *").unwrap(), "0 0 * JAN-MAR *");
        assert_eq!(normalize("  *   *   *   *   *  ").unwrap(), "* * * * *");
    }

    #[test]
    fn parse_field_bitmasks() {
        let s = parse("0-30/5 8-18 * * *").unwrap();
        for m in 0..60u32 {
            assert_eq!(
                bit(s.minutes, m),
                [0, 5, 10, 15, 20, 25, 30].contains(&m),
                "minute {m}"
            );
        }
        for h in 0..24u32 {
            assert_eq!(bit(s.hours, h), (8..=18).contains(&h), "hour {h}");
        }
        // `a/n` runs from a to the end of the range.
        let s = parse("5/15 * * * *").unwrap();
        for m in 0..60u32 {
            assert_eq!(
                bit(s.minutes, m),
                [5, 20, 35, 50].contains(&m),
                "minute {m}"
            );
        }
        // Sunday is both 0 and 7; names map as documented.
        let sunday = parse("0 0 * * 0").unwrap();
        let seven = parse("0 0 * * 7").unwrap();
        let sun = parse("0 0 * * SUN").unwrap();
        assert_eq!(sunday.dows, seven.dows);
        assert_eq!(sunday.dows, sun.dows);
        assert_eq!(sunday.dows, 1u64 << 0);
        let weekdays = parse("0 0 * * MON-FRI").unwrap();
        assert_eq!(weekdays.dows, 0b0111110);
        let weekends = parse("0 0 * * 6-7").unwrap();
        assert_eq!(weekends.dows, (1u64 << 6) | (1u64 << 0));
        let months = parse("0 0 * JAN-DEC *").unwrap();
        assert_eq!(months.months, 0b1_1111_1111_1110);
    }

    #[test]
    fn parse_rejects_unsupported_and_malformed() {
        let bad = [
            "",
            "*",
            "* * * *",
            "* * * * * *",
            "0 9 * * ?",
            "0 9 ? * *",
            "0 9 L * *",
            "0 9 * * 5#3",
            "0 9 15W * *",
            "0 9 * * MON#2",
            "@daily",
            "*/0 * * * *",
            "0-30/0 * * * *",
            "5-1 * * * *",
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * 32 * *",
            "* * * 0 *",
            "* * * 13 *",
            "* * * * 8",
            "1,,2 * * * *",
            ",1 * * * *",
            "1, * * * *",
            "* * * * FOO",
            "* * * * MON-",
            "1-2-3 * * * *",
            "1/2/3 * * * *",
            "* * * * * * *",
            "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 69 70 71 72 73 74 75 76 77 78 79 80 81 82 83 84 85 86 87 88 89 90 91 92 93 94 95 96 97 98 99 100 * * * *",
            "０ * * * *",
            "* * * * MON-FRI-",
        ];
        for expr in bad {
            assert!(parse(expr).is_err(), "{expr:?} should be rejected");
        }
        // Over-long expressions are rejected before parsing.
        let long = format!("0 {} * * *", "1,".repeat(80) + "1");
        assert!(parse(&long).is_err());
    }

    #[test]
    fn next_after_basic_and_month_year_boundaries() {
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        // Every minute: strictly after the given instant.
        let now = local_ms(&tz, 2026, 1, 15, 9, 0, 0);
        assert_eq!(
            next_in("* * * * *", now, &tz),
            Some(local_ms(&tz, 2026, 1, 15, 9, 1, 0))
        );
        assert_eq!(
            next_in("* * * * *", now + 30_000, &tz),
            Some(local_ms(&tz, 2026, 1, 15, 9, 1, 0))
        );
        // Fixed time of day.
        let now = local_ms(&tz, 2026, 1, 15, 8, 59, 0);
        assert_eq!(
            next_in("0 9 * * *", now, &tz),
            Some(local_ms(&tz, 2026, 1, 15, 9, 0, 0))
        );
        // Cross month: last day -> first day.
        let now = local_ms(&tz, 2026, 1, 31, 12, 0, 0);
        assert_eq!(
            next_in("0 0 1 * *", now, &tz),
            Some(local_ms(&tz, 2026, 2, 1, 0, 0, 0))
        );
        // Cross year.
        let now = local_ms(&tz, 2026, 12, 31, 23, 59, 0);
        assert_eq!(
            next_in("0 0 1 1 *", now, &tz),
            Some(local_ms(&tz, 2027, 1, 1, 0, 0, 0))
        );
        // Month end for 30-day month.
        let now = local_ms(&tz, 2026, 4, 30, 23, 59, 0);
        assert_eq!(
            next_in("0 0 1 * *", now, &tz),
            Some(local_ms(&tz, 2026, 5, 1, 0, 0, 0))
        );
    }

    #[test]
    fn next_after_feb_29() {
        let tz = FixedOffset::east_opt(0).unwrap();
        let now = local_ms(&tz, 2025, 3, 1, 0, 0, 0);
        assert_eq!(
            next_in("0 0 29 2 *", now, &tz),
            Some(local_ms(&tz, 2028, 2, 29, 0, 0, 0))
        );
        // From Feb 28 of a leap year to the next leap year's Feb 29 (2096 -> 2104
        // crosses 2100, which is not a leap year).
        let now = local_ms(&tz, 2096, 3, 1, 0, 0, 0);
        assert_eq!(
            next_in("0 0 29 2 *", now, &tz),
            Some(local_ms(&tz, 2104, 2, 29, 0, 0, 0))
        );
        // A schedule that can never fire is rejected when compiled.
        assert!(compile("0 0 30 2 *", now).is_err());
        assert!(compile("0 0 31 2 *", now).is_err());
    }

    #[test]
    fn next_after_day_of_month_or_day_of_week() {
        let tz = FixedOffset::east_opt(0).unwrap();
        // 2026-01-01 is a Thursday.
        // `13th OR Friday`: Friday Jan 2 comes first.
        let now = local_ms(&tz, 2026, 1, 1, 0, 0, 0);
        assert_eq!(
            next_in("0 0 13 * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 2, 0, 0, 0))
        );
        // From Sat Jan 10: the 13th (Tue) comes before Fri Jan 16.
        let now = local_ms(&tz, 2026, 1, 10, 0, 0, 0);
        assert_eq!(
            next_in("0 0 13 * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 13, 0, 0, 0))
        );
        // From Sat Jan 17: Friday Jan 23 comes before the 13th of February? No — Jan 13
        // is already past, Fri Jan 23 is next.
        let now = local_ms(&tz, 2026, 1, 17, 0, 0, 0);
        assert_eq!(
            next_in("0 0 13 * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 23, 0, 0, 0))
        );
        // When either day field is `*`, the other one alone decides (AND with "any day").
        let now = local_ms(&tz, 2026, 1, 1, 0, 0, 0);
        assert_eq!(
            next_in("0 0 13 * *", now, &tz),
            Some(local_ms(&tz, 2026, 1, 13, 0, 0, 0))
        );
        assert_eq!(
            next_in("0 0 * * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 2, 0, 0, 0))
        );
        // `*/n` in a day field still counts as a star field (Vixie sets the flag on '*').
        // `*/2` on day-of-month means odd days (1,3,5,...); `FRI` matches by AND,
        // so only odd Fridays match: Jan 2 (even) is skipped, Jan 9 is the first.
        let now = local_ms(&tz, 2026, 1, 1, 0, 0, 0); // Thursday Jan 1
        assert_eq!(
            next_in("0 0 */2 * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 9, 0, 0, 0))
        );
        let now = local_ms(&tz, 2026, 1, 2, 1, 0, 0);
        assert_eq!(
            next_in("0 0 */2 * FRI", now, &tz),
            Some(local_ms(&tz, 2026, 1, 9, 0, 0, 0))
        ); // even Fridays are skipped
    }

    // --- DST simulation with a tiny custom time zone --------------------------------
    //
    // Same wall-clock rules as a northern-hemisphere zone:
    //   spring: at 2026-03-08 02:00 UTC the offset jumps from +00:00 to +01:00
    //           (local 02:00..02:59 does not exist that day)
    //   fall:   at 2026-11-01 02:00 UTC the offset falls from +01:00 to +00:00
    //           (local 02:00..02:59 happens twice)

    #[derive(Clone, Debug)]
    struct FakeDst;

    #[derive(Clone, Copy, Debug)]
    struct FakeOffset(i32);

    impl std::fmt::Display for FakeOffset {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "{:+}s", self.0)
        }
    }

    impl chrono::Offset for FakeOffset {
        fn fix(&self) -> FixedOffset {
            FixedOffset::east_opt(self.0).expect("offset")
        }
    }

    impl FakeDst {
        fn spring() -> chrono::NaiveDateTime {
            NaiveDate::from_ymd_opt(2026, 3, 8)
                .unwrap()
                .and_hms_opt(2, 0, 0)
                .unwrap()
        }
        fn fall() -> chrono::NaiveDateTime {
            NaiveDate::from_ymd_opt(2026, 11, 1)
                .unwrap()
                .and_hms_opt(2, 0, 0)
                .unwrap()
        }
        fn offset_at_utc(utc: &chrono::NaiveDateTime) -> i32 {
            if *utc < Self::spring() {
                0
            } else if *utc < Self::fall() {
                3600
            } else {
                0
            }
        }
    }

    impl TimeZone for FakeDst {
        type Offset = FakeOffset;

        fn from_offset(_offset: &Self::Offset) -> Self {
            FakeDst
        }

        fn offset_from_local_date(&self, local: &NaiveDate) -> MappedLocalTime<Self::Offset> {
            self.offset_from_local_datetime(&local.and_hms_opt(12, 0, 0).unwrap())
        }

        fn offset_from_local_datetime(
            &self,
            local: &chrono::NaiveDateTime,
        ) -> MappedLocalTime<Self::Offset> {
            let mut candidates: Vec<(i64, FakeOffset)> = Vec::new();
            for offset in [0i32, 3600i32] {
                let utc = *local - chrono::TimeDelta::seconds(offset as i64);
                if Self::offset_at_utc(&utc) == offset {
                    candidates.push((utc.and_utc().timestamp(), FakeOffset(offset)));
                }
            }
            candidates.sort_by_key(|(ts, _)| *ts);
            match candidates.len() {
                0 => MappedLocalTime::None,
                1 => MappedLocalTime::Single(candidates[0].1),
                _ => MappedLocalTime::Ambiguous(candidates[0].1, candidates[1].1),
            }
        }

        fn offset_from_utc_date(&self, utc: &NaiveDate) -> Self::Offset {
            FakeOffset(Self::offset_at_utc(&utc.and_hms_opt(0, 0, 0).unwrap()))
        }

        fn offset_from_utc_datetime(&self, utc: &chrono::NaiveDateTime) -> Self::Offset {
            FakeOffset(Self::offset_at_utc(utc))
        }
    }

    fn fake_utc_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        FixedOffset::east_opt(0)
            .unwrap()
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn dst_spring_forward_skips_missing_minute() {
        let sched = parse("30 2 * * *").unwrap();
        // 2026-03-08 00:00 local (offset 0 = 00:00 UTC): 02:30 does not exist that day.
        let now = fake_utc_ms(2026, 3, 8, 0, 0);
        let next = next_after_in(&sched, now, &FakeDst).unwrap();
        // Next day 02:30 local is +01:00, i.e. 01:30 UTC on 2026-03-09.
        assert_eq!(next, fake_utc_ms(2026, 3, 9, 1, 30));
        // Just before the jump the 01:59 minute exists and 02:00 local is already gone.
        let now = fake_utc_ms(2026, 3, 8, 1, 30); // local 01:30
        let hourly = parse("*/30 * * * *").unwrap();
        let next = next_after_in(&hourly, now, &FakeDst).unwrap();
        // 02:00 and 02:30 local are both in the gap; the next existing boundary is
        // 03:00 local (+01:00) = 02:00 UTC.
        assert_eq!(next, fake_utc_ms(2026, 3, 8, 2, 0));
        assert_eq!(
            next_after_in(&sched, fake_utc_ms(2026, 3, 8, 1, 31), &FakeDst),
            Some(fake_utc_ms(2026, 3, 9, 1, 30))
        );
    }

    #[test]
    fn dst_fall_back_fires_repeated_minute_once() {
        let sched = parse("30 2 * * *").unwrap();
        // 2026-11-01 00:00 local (+01:00) = 2026-10-31 23:00 UTC.
        let now = fake_utc_ms(2026, 10, 31, 23, 0);
        // Local 02:30 occurs at 01:30 UTC (+01:00) and again at 02:30 UTC (+00:00).
        let first = next_after_in(&sched, now, &FakeDst).unwrap();
        assert_eq!(first, fake_utc_ms(2026, 11, 1, 1, 30));
        // Right after the first firing, the repeated minute must not fire again.
        let after_first = next_after_in(&sched, first, &FakeDst).unwrap();
        assert_eq!(after_first, fake_utc_ms(2026, 11, 2, 2, 30)); // next day 02:30 local (+00:00)
        // During the repeated hour (after the clocks went back) the minute is skipped too.
        let during_repeat =
            next_after_in(&sched, fake_utc_ms(2026, 11, 1, 2, 0), &FakeDst).unwrap();
        assert_eq!(during_repeat, fake_utc_ms(2026, 11, 2, 2, 30));
        // Before the first occurrence (local 02:00 +01:00 = 01:00 UTC) it fires at 01:30 UTC.
        let before = next_after_in(&sched, fake_utc_ms(2026, 11, 1, 1, 0), &FakeDst).unwrap();
        assert_eq!(before, fake_utc_ms(2026, 11, 1, 1, 30));
    }

    // --- Tick / CRUD -----------------------------------------------------------------

    fn insert_job(
        conn: &Connection,
        id: &str,
        expr: &str,
        channel: &str,
        recipients: Option<&str>,
        next_run_at: i64,
        on_missed: &str,
    ) {
        conn.execute(
            "INSERT INTO cron_job(id,name,expr,channel_id,recipient_ids,text,enabled,on_missed,\
             created_at,updated_at,next_run_at,last_error,run_count,fail_count) \
             VALUES(?1,?2,?3,?4,?5,'定时提醒',1,?6,0,0,?7,'',0,0)",
            params![
                id,
                format!("job {id}"),
                expr,
                channel,
                recipients,
                on_missed,
                next_run_at
            ],
        )
        .unwrap();
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    fn job_field(conn: &Connection, id: &str) -> Job {
        load_job(conn, id).unwrap().unwrap()
    }

    fn run_partners(conn: &Connection, request: &str) -> Vec<String> {
        conn.prepare("SELECT r.partner_id FROM run r JOIN message m ON m.id=r.message_id WHERE m.request_id=?1 ORDER BY r.partner_id")
            .unwrap()
            .query_map([request], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    }

    #[test]
    fn tick_fires_due_job_as_cron_message() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(&conn, "j1", "* * * * *", "direct", None, t0, "skip");
        let now = t0 + 5_000;
        let outcomes = tick(&mut conn, now, 60_000).unwrap();
        assert_eq!(outcomes.len(), 1);
        let Outcome::Fired(message_id) = &outcomes[0] else {
            panic!("expected fired: {:?}", outcomes[0]);
        };
        let (kind, request, author, text, channel): (String, String, String, String, String) = conn
            .query_row(
                "SELECT kind,request_id,author_id,text,channel_id FROM message WHERE id=?1",
                [message_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(kind, "cron");
        assert_eq!(request, format!("cron:j1:{t0}"));
        assert_eq!(author, "owner");
        assert_eq!(text, "定时提醒");
        assert_eq!(channel, "direct");
        // Routed through the normal activity path: one recipient and one run for codex.
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM recipient WHERE message_id='{message_id}'")
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM run WHERE message_id='{message_id}'")
            ),
            1
        );
        let job = job_field(&conn, "j1");
        assert_eq!(job.last_status.as_deref(), Some("ok"));
        assert_eq!(job.last_error, "");
        assert_eq!(job.last_run_at, Some(now));
        assert_eq!(job.last_run_id.as_deref(), Some(message_id.as_str()));
        assert_eq!(job.run_count, 1);
        assert_eq!(job.fail_count, 0);
        assert_eq!(job.next_run_at, t0 + 60_000);
        // The event carries the message key too.
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM event WHERE request_id='cron:j1:{t0}'")
            ),
            1
        );
        // Not due anymore.
        assert!(tick(&mut conn, now, 60_000).unwrap().is_empty());
    }

    #[test]
    fn tick_fires_team_job_for_selected_recipients() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        // Team 'home' + channel 'general' with explicit recipients.
        insert_job(
            &conn,
            "j1",
            "* * * * *",
            "general",
            Some("[\"codex\",\"gemini\"]"),
            t0,
            "skip",
        );
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert!(matches!(outcomes[0], Outcome::Fired(_)));
        let runs: Vec<String> = conn
            .prepare("SELECT r.partner_id FROM run r JOIN message m ON m.id=r.message_id WHERE m.request_id=?1 ORDER BY r.partner_id")
            .unwrap()
            .query_map([format!("cron:j1:{t0}")], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(runs, vec!["codex", "gemini"]);
    }

    #[test]
    fn tick_fires_team_all_members_job_using_members_at_fire_time() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        // S110: recipient_ids NULL on a team channel = every active member at fire time.
        insert_job(&conn, "all", "* * * * *", "general", None, t0, "skip");
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert!(matches!(outcomes[0], Outcome::Fired(_)));
        assert_eq!(
            run_partners(&conn, &format!("cron:all:{t0}")),
            vec!["claude", "codex", "deepseek", "gemini"]
        );

        // A partner who joins after the job was saved is included on the next fire.
        conn.execute(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('newbie','desktop','custom','Newbie','custom')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO membership(team_id,partner_id) VALUES('home','newbie')",
            [],
        )
        .unwrap();
        let t1 = t0 + 60_000;
        let outcomes = tick(&mut conn, t1, 60_000).unwrap();
        assert!(matches!(outcomes[0], Outcome::Fired(_)));
        assert_eq!(
            run_partners(&conn, &format!("cron:all:{t1}")),
            vec!["claude", "codex", "deepseek", "gemini", "newbie"]
        );

        // A hidden member is skipped on the following fire.
        conn.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('home','gemini')",
            [],
        )
        .unwrap();
        let t2 = t1 + 60_000;
        let outcomes = tick(&mut conn, t2, 60_000).unwrap();
        assert!(matches!(outcomes[0], Outcome::Fired(_)));
        assert_eq!(
            run_partners(&conn, &format!("cron:all:{t2}")),
            vec!["claude", "codex", "deepseek", "newbie"]
        );
    }

    #[test]
    fn team_all_members_job_with_no_active_members_fails() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        // 'lab' has only codex; hiding codex leaves no active member to deliver to.
        insert_job(&conn, "all", "* * * * *", "lab", None, t0, "skip");
        conn.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('lab','codex')",
            [],
        )
        .unwrap();
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Failed]);
        let job = job_field(&conn, "all");
        assert_eq!(job.last_error, "no active recipients");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
    }

    #[test]
    fn team_all_members_job_caps_at_12_and_rejects_larger_team() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        for i in 0..12 {
            let id = format!("x{i:02}");
            conn.execute(
                "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES(?1,'desktop','custom',?1,'custom')",
                [&id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO membership(team_id,partner_id) VALUES('lab',?1)",
                [&id],
            )
            .unwrap();
        }
        // lab now has codex + 12 = 13 active members: an "everyone" job cannot be saved,
        // the same 12 cap as an explicit recipient list.
        let mut all = create_req("cap", "0 9 * * *", "lab");
        all.recipient_ids = Some(vec![]);
        assert!(matches!(create_job(&mut conn, &all), Err(Error::Invalid)));

        // At 12 active members (drop one) it saves; if the team grows past 12 later,
        // firing fails with a clear error instead of silently dropping members.
        conn.execute(
            "DELETE FROM membership WHERE team_id='lab' AND partner_id='x11'",
            [],
        )
        .unwrap();
        let job = create_job(&mut conn, &all).unwrap();
        assert_eq!(job.recipient_ids, None);
        conn.execute(
            "INSERT INTO membership(team_id,partner_id) VALUES('lab','x11')",
            [],
        )
        .unwrap();
        insert_job(&conn, "all13", "* * * * *", "lab", None, t0, "skip");
        let ids = active_team_members(&conn, "lab").unwrap();
        let old_list = serde_json::to_string(&ids).unwrap();
        insert_job(
            &conn,
            "old13",
            "* * * * *",
            "lab",
            Some(&old_list),
            t0,
            "skip",
        );
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Failed, Outcome::Failed]);
        assert_eq!(job_field(&conn, "old13").fail_count, 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run"), 0);
        let saved = job_field(&conn, "all13");
        assert_eq!(saved.last_error, "team has 13 recipients (max 12)");
        assert_eq!(saved.fail_count, 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
    }

    #[test]
    fn tick_missed_skip_marks_without_sending() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(&conn, "j1", "* * * * *", "direct", None, t0, "skip");
        let now = t0 + 61_000; // late by 61 s > grace 60 s
        let outcomes = tick(&mut conn, now, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Missed]);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
        let job = job_field(&conn, "j1");
        assert_eq!(job.last_status.as_deref(), Some("missed"));
        assert_eq!(job.run_count, 0);
        assert_eq!(job.fail_count, 0);
        assert_eq!(job.last_run_at, None);
        assert_eq!(job.next_run_at, t0 + 120_000);
    }

    #[test]
    fn tick_missed_run_once_catches_up_within_24h_only() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(&conn, "j1", "* * * * *", "direct", None, t0, "run_once");
        let now = t0 + 2 * 3600 * 1000; // two hours late
        let outcomes = tick(&mut conn, now, 60_000).unwrap();
        let Outcome::Fired(message_id) = &outcomes[0] else {
            panic!("expected fired: {:?}", outcomes[0]);
        };
        let request: String = conn
            .query_row(
                "SELECT request_id FROM message WHERE id=?1",
                [message_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(request, format!("cron:j1:{t0}"));
        let job = job_field(&conn, "j1");
        assert_eq!(job.last_status.as_deref(), Some("ok"));
        assert_eq!(job.last_run_at, Some(now));
        assert_eq!(job.run_count, 1);
        assert_eq!(job.next_run_at, now - now % 60_000 + 60_000);

        // Exactly 24 hours late still catches up ...
        let mut conn = test_db();
        insert_job(&conn, "j2", "* * * * *", "direct", None, t0, "run_once");
        let at_limit = t0 + MAX_CATCHUP_MS;
        let outcomes = tick(&mut conn, at_limit, 60_000).unwrap();
        assert!(
            matches!(outcomes[0], Outcome::Fired(_)),
            "{:?}",
            outcomes[0]
        );

        // ... one millisecond later it is just missed.
        let mut conn = test_db();
        insert_job(&conn, "j3", "* * * * *", "direct", None, t0, "run_once");
        let beyond = t0 + MAX_CATCHUP_MS + 1;
        let outcomes = tick(&mut conn, beyond, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Missed]);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
        assert_eq!(
            job_field(&conn, "j3").last_status.as_deref(),
            Some("missed")
        );
    }

    #[test]
    fn tick_is_idempotent_when_message_already_exists() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(&conn, "j1", "* * * * *", "direct", None, t0, "skip");
        let now = t0 + 5_000;
        let first = tick(&mut conn, now, 60_000).unwrap();
        let Outcome::Fired(message_id) = &first[0] else {
            panic!()
        };
        // Simulate a crash between the insert and the job update: next_run_at back at t0.
        conn.execute(
            "UPDATE cron_job SET next_run_at=?1, last_run_id=NULL, last_run_at=NULL, run_count=0, last_status=NULL WHERE id='j1'",
            [t0],
        )
        .unwrap();
        let second = tick(&mut conn, now, 60_000).unwrap();
        assert_eq!(second, vec![Outcome::Fired(message_id.clone())]);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 1);
        let job = job_field(&conn, "j1");
        assert_eq!(job.next_run_at, t0 + 60_000);
        assert_eq!(job.run_count, 0); // only next_run_at moved on a replay
        assert_eq!(job.last_run_id, None);
        // Normal tick after recovery moves on and fires the next minute.
        let third = tick(&mut conn, t0 + 65_000, 60_000).unwrap();
        assert!(matches!(third[0], Outcome::Fired(_)));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 2);
        assert_eq!(job_field(&conn, "j1").run_count, 1);
    }

    #[test]
    fn tick_processes_at_most_20_jobs() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        for i in 0..25 {
            insert_job(
                &conn,
                &format!("j{i:02}"),
                "* * * * *",
                "direct",
                None,
                t0,
                "skip",
            );
        }
        let first = tick(&mut conn, t0 + 1_000, 60_000).unwrap();
        assert_eq!(first.len(), 20);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='cron'"),
            20
        );
        let second = tick(&mut conn, t0 + 1_000, 60_000).unwrap();
        assert_eq!(second.len(), 5);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='cron'"),
            25
        );
        assert!(tick(&mut conn, t0 + 1_000, 60_000).unwrap().is_empty());
    }

    #[test]
    fn tick_ignores_disabled_and_future_jobs() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(
            &conn,
            "future",
            "* * * * *",
            "direct",
            None,
            t0 + 120_000,
            "skip",
        );
        insert_job(&conn, "disabled", "* * * * *", "direct", None, t0, "skip");
        conn.execute("UPDATE cron_job SET enabled=0 WHERE id='disabled'", [])
            .unwrap();
        assert!(tick(&mut conn, t0 + 1_000, 60_000).unwrap().is_empty());
        assert!(tick(&mut conn, t0 + 121_000, 60_000).unwrap().len() == 1);
    }

    #[test]
    fn five_consecutive_failures_disable_the_job() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        // Team 'lab' only has codex; claude is not an active member there.
        insert_job(
            &conn,
            "bad",
            "* * * * *",
            "lab",
            Some("[\"claude\"]"),
            t0,
            "skip",
        );
        let mut now = t0;
        for attempt in 1..=5 {
            let outcomes = tick(&mut conn, now, 60_000).unwrap();
            assert_eq!(outcomes, vec![Outcome::Failed], "attempt {attempt}");
            let job = job_field(&conn, "bad");
            assert_eq!(job.fail_count, attempt);
            assert_eq!(job.last_status.as_deref(), Some("error"));
            assert_eq!(job.run_count, 0);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
            if attempt < 5 {
                assert!(job.enabled, "still enabled after {attempt}");
                assert_eq!(job.last_error, "no active recipients");
            } else {
                assert!(!job.enabled, "disabled after 5 failures");
                assert!(
                    job.last_error.contains("auto-disabled"),
                    "{}",
                    job.last_error
                );
                assert!(
                    job.last_error.contains("no active recipients"),
                    "{}",
                    job.last_error
                );
            }
            now = job.next_run_at;
        }
        // Disabled: a due tick does nothing anymore.
        assert!(tick(&mut conn, now + 60_000, 60_000).unwrap().is_empty());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
    }

    #[test]
    fn success_resets_failure_count_and_error() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        insert_job(
            &conn,
            "j1",
            "* * * * *",
            "lab",
            Some("[\"claude\"]"),
            t0,
            "skip",
        );
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Failed]);
        assert_eq!(job_field(&conn, "j1").fail_count, 1);
        // Fix the target (codex is an active member of lab).
        conn.execute(
            "UPDATE cron_job SET recipient_ids='[\"codex\"]' WHERE id='j1'",
            [],
        )
        .unwrap();
        let outcomes = tick(&mut conn, t0 + 60_000, 60_000).unwrap();
        assert!(
            matches!(outcomes[0], Outcome::Fired(_)),
            "{:?}",
            outcomes[0]
        );
        let job = job_field(&conn, "j1");
        assert_eq!(job.fail_count, 0);
        assert_eq!(job.last_error, "");
        assert_eq!(job.last_status.as_deref(), Some("ok"));
    }

    #[test]
    fn failed_fire_respects_channel_target_state() {
        let mut conn = test_db();
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        // Direct channel whose partner is not an active member of its team: build a
        // direct channel in a team where the partner is not a member.
        conn.execute(
            "INSERT INTO team(id,device_id,name) VALUES('empty','desktop','Empty')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO membership(team_id,partner_id) VALUES('empty','codex')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO channel(id,team_id,kind,partner_id,name) VALUES('dm-empty','empty','direct','codex','Codex')",
            [],
        )
        .unwrap();
        // Hide the partner from the team so it is no longer an active member.
        conn.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('empty','codex')",
            [],
        )
        .unwrap();
        insert_job(&conn, "j1", "* * * * *", "dm-empty", None, t0, "skip");
        let outcomes = tick(&mut conn, t0, 60_000).unwrap();
        assert_eq!(outcomes, vec![Outcome::Failed]);
        let job = job_field(&conn, "j1");
        assert_eq!(job.last_error, "no active recipients");
        assert_eq!(job.last_status.as_deref(), Some("error"));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
    }

    // --- CRUD --------------------------------------------------------------------------

    fn create_req(request: &str, expr: &str, channel: &str) -> CreateCronJob {
        CreateCronJob {
            request_id: request.to_string(),
            name: "  早安提醒  ".to_string(),
            expr: expr.to_string(),
            channel_id: channel.to_string(),
            recipient_ids: if channel == "general" {
                Some(vec!["codex".to_string()])
            } else {
                None
            },
            text: "大家早上好".to_string(),
            enabled: None,
            on_missed: None,
        }
    }

    #[test]
    fn create_normalizes_and_replays_idempotently() {
        let mut conn = test_db();
        let req = create_req("req-create-1", "  0  9  *  *  MON-FRI ", "general");
        let job = create_job(&mut conn, &req).unwrap();
        assert_eq!(job.name, "早安提醒");
        assert_eq!(job.expr, "0 9 * * MON-FRI");
        assert_eq!(job.channel_id, "general");
        assert_eq!(job.recipient_ids, Some(vec!["codex".to_string()]));
        assert!(job.enabled);
        assert_eq!(job.on_missed, "skip");
        assert_eq!(job.run_count, 0);
        assert_eq!(job.created_at, job.updated_at);
        assert_eq!(job.last_status, None);
        assert_eq!(job.last_error, "");
        assert!(job.next_run_at > job.created_at);
        assert_eq!(list_jobs(&mut conn).unwrap().items.len(), 1);

        // Same request_id + same body: the stored job is returned, nothing new is stored.
        let replay = create_job(&mut conn, &req).unwrap();
        assert_eq!(replay.id, job.id);
        assert_eq!(list_jobs(&mut conn).unwrap().items.len(), 1);

        // Same request_id + different body: KEY_REUSE.
        let mut other = req.clone();
        other.text = "不同的内容".to_string();
        assert!(matches!(
            create_job(&mut conn, &other),
            Err(Error::KeyReuse)
        ));

        // A fresh request_id with a bad request_id shape is invalid.
        let mut bad_key = create_req("has space", "0 9 * * *", "general");
        bad_key.request_id = "has space".to_string();
        assert!(matches!(
            create_job(&mut conn, &bad_key),
            Err(Error::Invalid)
        ));
        // Different request ids create separate jobs.
        let second = create_job(
            &mut conn,
            &create_req("req-create-2", "0 9 * * *", "general"),
        )
        .unwrap();
        assert_ne!(second.id, job.id);
        assert_eq!(list_jobs(&mut conn).unwrap().items.len(), 2);
    }

    #[test]
    fn create_rejects_invalid_input() {
        let mut conn = test_db();
        let before = list_jobs(&mut conn).unwrap().items.len();

        // Bad expression (syntax and never-firing).
        assert!(matches!(
            create_job(&mut conn, &create_req("r1", "0 9 * *", "general")),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            create_job(&mut conn, &create_req("r2", "0 0 30 2 *", "general")),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            create_job(&mut conn, &create_req("r3", "0 9 * * ?", "general")),
            Err(Error::Invalid)
        ));

        // Bad name.
        let mut bad = create_req("r4", "0 9 * * *", "general");
        bad.name = "   ".to_string();
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));
        let mut bad = create_req("r5", "0 9 * * *", "general");
        bad.name = "字".repeat(81);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));

        // Bad text.
        let mut bad = create_req("r6", "0 9 * * *", "general");
        bad.text = " \n ".to_string();
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));
        let mut bad = create_req("r7", "0 9 * * *", "general");
        bad.text = "x".repeat(crate::db::MAX_TEXT + 1);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));

        // Unknown channel is 404.
        assert!(matches!(
            create_job(&mut conn, &create_req("r8", "0 9 * * *", "nope")),
            Err(Error::Missing)
        ));

        // Direct channel must not carry recipient_ids (not even an empty list).
        let mut bad = create_req("r9", "0 9 * * *", "direct");
        bad.recipient_ids = Some(vec!["codex".to_string()]);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));
        let mut bad = create_req("r9b", "0 9 * * *", "direct");
        bad.recipient_ids = Some(vec![]);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));

        // S110: a team channel without recipients (None or []) means "every active member
        // when the job fires" and is stored as NULL.
        let mut all = create_req("r10", "0 9 * * *", "general");
        all.recipient_ids = None;
        assert_eq!(create_job(&mut conn, &all).unwrap().recipient_ids, None);
        let mut all = create_req("r11", "0 9 * * *", "general");
        all.recipient_ids = Some(vec![]);
        assert_eq!(create_job(&mut conn, &all).unwrap().recipient_ids, None);

        // Recipients must be active members of that team and unique.
        let mut bad = create_req("r12", "0 9 * * *", "lab");
        bad.recipient_ids = Some(vec!["claude".to_string()]);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));
        let mut bad = create_req("r13", "0 9 * * *", "general");
        bad.recipient_ids = Some(vec!["codex".to_string(), "codex".to_string()]);
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));
        let mut bad = create_req("r14", "0 9 * * *", "general");
        bad.recipient_ids = Some((0..65).map(|i| format!("p{i}")).collect());
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));

        // Unknown on_missed.
        let mut bad = create_req("r15", "0 9 * * *", "general");
        bad.on_missed = Some("ask".to_string());
        assert!(matches!(create_job(&mut conn, &bad), Err(Error::Invalid)));

        // Direct channel without recipients and explicit enabled=false is fine.
        let mut good = create_req("r16", "0 9 * * *", "direct");
        good.enabled = Some(false);
        good.on_missed = Some("run_once".to_string());
        let job = create_job(&mut conn, &good).unwrap();
        assert!(!job.enabled);
        assert_eq!(job.on_missed, "run_once");
        assert_eq!(job.recipient_ids, None);

        assert_eq!(list_jobs(&mut conn).unwrap().items.len(), before + 3);
    }

    #[test]
    fn patch_checks_revision_and_applies_fields() {
        let mut conn = test_db();
        let job = create_job(&mut conn, &create_req("c1", "0 9 * * *", "general")).unwrap();
        let base = PatchCronJob {
            request_id: "p1".to_string(),
            expected_updated_at: job.updated_at,
            name: Some("  新名字 ".to_string()),
            expr: None,
            channel_id: None,
            recipient_ids: None,
            text: Some("新内容".to_string()),
            enabled: None,
            on_missed: Some("run_once".to_string()),
        };
        // Wrong revision -> 409.
        let mut stale = base.clone();
        stale.request_id = "p-stale".to_string();
        stale.expected_updated_at = job.updated_at - 1;
        assert!(matches!(
            patch_job(&mut conn, &job.id, &stale),
            Err(Error::Revision)
        ));
        // Empty patch is invalid.
        let empty = PatchCronJob {
            request_id: "p-empty".to_string(),
            expected_updated_at: job.updated_at,
            name: None,
            expr: None,
            channel_id: None,
            recipient_ids: None,
            text: None,
            enabled: None,
            on_missed: None,
        };
        assert!(matches!(
            patch_job(&mut conn, &job.id, &empty),
            Err(Error::Invalid)
        ));

        let updated = patch_job(&mut conn, &job.id, &base).unwrap();
        assert_eq!(updated.name, "新名字");
        assert_eq!(updated.text, "新内容");
        assert_eq!(updated.on_missed, "run_once");
        assert_eq!(updated.expr, "0 9 * * *");
        assert_eq!(updated.next_run_at, job.next_run_at);
        assert!(updated.updated_at >= job.updated_at);
        assert_eq!(updated.created_at, job.created_at);
        assert_eq!(list_jobs(&mut conn).unwrap().items.len(), 1);

        // Same request_id again replays the same response; different body -> KEY_REUSE.
        let replay = patch_job(&mut conn, &job.id, &base).unwrap();
        assert_eq!(replay.id, updated.id);
        assert_eq!(replay.name, updated.name);
        assert_eq!(replay.text, updated.text);
        assert_eq!(replay.on_missed, updated.on_missed);
        assert_eq!(replay.updated_at, updated.updated_at);
        let mut conflict = base.clone();
        conflict.text = Some("别的内容".to_string());
        assert!(matches!(
            patch_job(&mut conn, &job.id, &conflict),
            Err(Error::KeyReuse)
        ));

        // Old expected_updated_at is stale now.
        let mut stale2 = base.clone();
        stale2.request_id = "p-stale2".to_string();
        assert!(matches!(
            patch_job(&mut conn, &job.id, &stale2),
            Err(Error::Revision)
        ));

        // Changing expr recomputes next_run_at (the old one is in the past).
        let mut change_expr = PatchCronJob {
            request_id: "p2".to_string(),
            expected_updated_at: updated.updated_at,
            name: None,
            expr: Some("  30 23 * * * ".to_string()),
            channel_id: None,
            recipient_ids: None,
            text: None,
            enabled: None,
            on_missed: None,
        };
        let changed = patch_job(&mut conn, &job.id, &change_expr).unwrap();
        assert_eq!(changed.expr, "30 23 * * *");
        assert_ne!(changed.next_run_at, updated.next_run_at);
        assert_eq!(
            changed.next_run_at,
            next_for("30 23 * * *", changed.updated_at).unwrap()
        );

        // Unknown job -> 404.
        change_expr.request_id = "p3".to_string();
        change_expr.expected_updated_at = changed.updated_at;
        assert!(matches!(
            patch_job(&mut conn, "nope", &change_expr),
            Err(Error::Missing)
        ));
    }

    #[test]
    fn patch_channel_and_recipients_rules() {
        let mut conn = test_db();
        let job = create_job(&mut conn, &create_req("c1", "0 9 * * *", "general")).unwrap();
        // Switch team -> direct: recipients must become NULL (no recipient_ids needed).
        let to_direct = PatchCronJob {
            request_id: "p1".to_string(),
            expected_updated_at: job.updated_at,
            name: None,
            expr: None,
            channel_id: Some("direct".to_string()),
            recipient_ids: None,
            text: None,
            enabled: None,
            on_missed: None,
        };
        let direct = patch_job(&mut conn, &job.id, &to_direct).unwrap();
        assert_eq!(direct.channel_id, "direct");
        assert_eq!(direct.recipient_ids, None);

        // S110: direct -> team without recipients is now "every active member at fire time"
        // (stored as NULL) instead of an error.
        let to_team = PatchCronJob {
            request_id: "p2".to_string(),
            expected_updated_at: direct.updated_at,
            name: None,
            expr: None,
            channel_id: Some("general".to_string()),
            recipient_ids: None,
            text: None,
            enabled: None,
            on_missed: None,
        };
        let everyone = patch_job(&mut conn, &job.id, &to_team).unwrap();
        assert_eq!(everyone.channel_id, "general");
        assert_eq!(everyone.recipient_ids, None);

        // A direct patch carrying recipient_ids (even an empty list) is invalid.
        let to_direct_bad = PatchCronJob {
            request_id: "p2b".to_string(),
            expected_updated_at: everyone.updated_at,
            name: None,
            expr: None,
            channel_id: Some("direct".to_string()),
            recipient_ids: Some(vec![]),
            text: None,
            enabled: None,
            on_missed: None,
        };
        assert!(matches!(
            patch_job(&mut conn, &job.id, &to_direct_bad),
            Err(Error::Invalid)
        ));

        // "Everyone" can be replaced with an explicit list.
        let swap = PatchCronJob {
            request_id: "p3".to_string(),
            expected_updated_at: everyone.updated_at,
            name: None,
            expr: None,
            channel_id: None,
            recipient_ids: Some(vec!["codex".to_string(), "claude".to_string()]),
            text: None,
            enabled: None,
            on_missed: None,
        };
        let team = patch_job(&mut conn, &job.id, &swap).unwrap();
        assert_eq!(
            team.recipient_ids,
            Some(vec!["codex".to_string(), "claude".to_string()])
        );

        // Omitting recipient_ids still means "no change".
        let rename = PatchCronJob {
            request_id: "p3b".to_string(),
            expected_updated_at: team.updated_at,
            name: Some("改个名".to_string()),
            expr: None,
            channel_id: None,
            recipient_ids: None,
            text: None,
            enabled: None,
            on_missed: None,
        };
        let kept = patch_job(&mut conn, &job.id, &rename).unwrap();
        assert_eq!(kept.name, "改个名");
        assert_eq!(
            kept.recipient_ids,
            Some(vec!["codex".to_string(), "claude".to_string()])
        );

        // PATCH recipientIds: [] switches a team job back to "everyone" (stored as NULL).
        let back = PatchCronJob {
            request_id: "p4".to_string(),
            expected_updated_at: kept.updated_at,
            name: None,
            expr: None,
            channel_id: None,
            recipient_ids: Some(vec![]),
            text: None,
            enabled: None,
            on_missed: None,
        };
        let back = patch_job(&mut conn, &job.id, &back).unwrap();
        assert_eq!(back.recipient_ids, None);

        // A direct patch carrying an explicit list is invalid (unchanged rule).
        let to_direct_bad = PatchCronJob {
            request_id: "p5".to_string(),
            expected_updated_at: back.updated_at,
            name: None,
            expr: None,
            channel_id: Some("direct".to_string()),
            recipient_ids: Some(vec!["codex".to_string()]),
            text: None,
            enabled: None,
            on_missed: None,
        };
        assert!(matches!(
            patch_job(&mut conn, &job.id, &to_direct_bad),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn patch_disable_then_enable_recomputes_schedule() {
        let mut conn = test_db();
        let job = create_job(&mut conn, &create_req("c1", "0 9 * * *", "general")).unwrap();
        // Disable.
        let disable = PatchCronJob {
            request_id: "p1".to_string(),
            expected_updated_at: job.updated_at,
            name: None,
            expr: None,
            channel_id: None,
            recipient_ids: None,
            text: None,
            enabled: Some(false),
            on_missed: None,
        };
        let disabled = patch_job(&mut conn, &job.id, &disable).unwrap();
        assert!(!disabled.enabled);
        // Pretend the job sat disabled for a long time (next_run_at far in the past) and
        // accumulated failures.
        conn.execute(
            "UPDATE cron_job SET next_run_at=1, fail_count=4 WHERE id=?1",
            [&job.id],
        )
        .unwrap();
        let reloaded = job_field(&conn, &job.id);
        let enable = PatchCronJob {
            request_id: "p2".to_string(),
            expected_updated_at: reloaded.updated_at,
            name: None,
            expr: None,
            channel_id: None,
            recipient_ids: None,
            text: None,
            enabled: Some(true),
            on_missed: None,
        };
        let enabled = patch_job(&mut conn, &job.id, &enable).unwrap();
        assert!(enabled.enabled);
        assert!(enabled.next_run_at > enabled.updated_at);
        assert_eq!(
            enabled.next_run_at,
            next_for(&job.expr, enabled.updated_at).unwrap()
        );
        assert_eq!(job_field(&conn, &job.id).fail_count, 0);
    }

    #[test]
    fn delete_is_idempotent_and_missing_afterwards() {
        let mut conn = test_db();
        let job = create_job(&mut conn, &create_req("c1", "0 9 * * *", "general")).unwrap();
        let del = DeleteCronJob {
            request_id: "d1".to_string(),
        };
        let out = delete_job(&mut conn, &job.id, &del).unwrap();
        assert_eq!(out.id, job.id);
        assert!(list_jobs(&mut conn).unwrap().items.is_empty());
        // Replay of the same request_id returns the same receipt.
        assert_eq!(delete_job(&mut conn, &job.id, &del).unwrap().id, job.id);
        // A new request_id on the deleted job is 404.
        let again = DeleteCronJob {
            request_id: "d2".to_string(),
        };
        assert!(matches!(
            delete_job(&mut conn, &job.id, &again),
            Err(Error::Missing)
        ));
        // Same request_id with another job id is KEY_REUSE.
        let other = create_job(&mut conn, &create_req("c2", "0 9 * * *", "general")).unwrap();
        assert!(matches!(
            delete_job(&mut conn, &other.id, &del),
            Err(Error::KeyReuse)
        ));
    }

    #[test]
    fn run_now_fires_once_per_request_id() {
        let mut conn = test_db();
        let job = create_job(&mut conn, &create_req("c1", "0 9 * * *", "direct")).unwrap();
        let before_next = job.next_run_at;
        let req = RunCronJob {
            request_id: "run-1".to_string(),
        };
        let first = run_job(&mut conn, &job.id, &req).unwrap();
        assert!(!first.message_id.is_empty());
        let (kind, text, request, seq): (String, String, String, i64) = conn
            .query_row(
                "SELECT kind,text,request_id,channel_seq FROM message WHERE id=?1",
                [&first.message_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(kind, "cron");
        assert_eq!(text, "大家早上好");
        assert_eq!(request, format!("cron:run:{}:run-1", job.id));
        assert!(seq > 0);
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM run WHERE message_id=?1",
                [&first.message_id],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        let after = job_field(&conn, &job.id);
        assert_eq!(after.last_status.as_deref(), Some("ok"));
        assert_eq!(
            after.last_run_id.as_deref(),
            Some(first.message_id.as_str())
        );
        assert_eq!(after.last_run_at, Some(after.updated_at));
        assert_eq!(after.run_count, 1);
        assert_eq!(after.next_run_at, before_next); // run now leaves the schedule alone

        // Same request_id: same message id, no new message.
        let replay = run_job(&mut conn, &job.id, &req).unwrap();
        assert_eq!(replay.message_id, first.message_id);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='cron'"),
            1
        );
        assert_eq!(job_field(&conn, &job.id).run_count, 1);

        // Same request_id with another job is KEY_REUSE.
        let other = create_job(&mut conn, &create_req("c2", "0 9 * * *", "direct")).unwrap();
        assert!(matches!(
            run_job(&mut conn, &other.id, &req),
            Err(Error::KeyReuse)
        ));

        // A fresh request_id fires again.
        let second = run_job(
            &mut conn,
            &job.id,
            &RunCronJob {
                request_id: "run-2".to_string(),
            },
        )
        .unwrap();
        assert_ne!(second.message_id, first.message_id);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='cron'"),
            2
        );
        assert_eq!(job_field(&conn, &job.id).run_count, 2);
        // Run now works even when the job is disabled; the next_run_at still stays.
        conn.execute("UPDATE cron_job SET enabled=0 WHERE id=?1", [&job.id])
            .unwrap();
        let third = run_job(
            &mut conn,
            &job.id,
            &RunCronJob {
                request_id: "run-3".to_string(),
            },
        )
        .unwrap();
        assert_ne!(third.message_id, second.message_id);
        assert_eq!(job_field(&conn, &job.id).next_run_at, before_next);

        // Unknown job -> 404.
        assert!(matches!(
            run_job(
                &mut conn,
                "nope",
                &RunCronJob {
                    request_id: "run-4".to_string()
                }
            ),
            Err(Error::Missing)
        ));
    }

    #[test]
    fn run_now_rejected_target_records_error_without_receipt() {
        let mut conn = test_db();
        insert_job(
            &conn,
            "bad",
            "0 9 * * *",
            "lab",
            Some("[\"claude\"]"),
            utc_minute(2026, 1, 15, 10, 0),
            "skip",
        );
        let req = RunCronJob {
            request_id: "run-bad".to_string(),
        };
        assert!(matches!(
            run_job(&mut conn, "bad", &req),
            Err(Error::Invalid)
        ));
        let job = job_field(&conn, "bad");
        assert_eq!(job.last_status.as_deref(), Some("error"));
        assert_eq!(job.last_error, "no active recipients");
        assert_eq!(job.fail_count, 0);
        assert_eq!(job.run_count, 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), 0);
        // Nothing was stored for that request_id, so it can be retried.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cron_receipt"), 0);
        // Fix the target: the same request_id now goes through.
        conn.execute(
            "UPDATE cron_job SET recipient_ids='[\"codex\"]' WHERE id='bad'",
            [],
        )
        .unwrap();
        let fired = run_job(&mut conn, "bad", &req).unwrap();
        assert!(!fired.message_id.is_empty());
        assert_eq!(job_field(&conn, "bad").last_status.as_deref(), Some("ok"));
    }

    #[test]
    fn minute_boundary_next_for_is_stable_across_time_zones() {
        // `next_for` uses the machine's local zone; an every-minute schedule is the same
        // in every whole-minute-offset zone, so the tick tests above stay portable.
        let t0 = utc_minute(2026, 1, 15, 10, 0);
        assert_eq!(next_for("* * * * *", t0 + 5_000).unwrap(), t0 + 60_000);
        assert_eq!(next_for("* * * * *", t0).unwrap(), t0 + 60_000);
        assert_eq!(next_for("* * * * *", t0 + 59_999).unwrap(), t0 + 60_000);
        assert_eq!(next_for("* * * * *", t0 + 60_000).unwrap(), t0 + 120_000);
    }
}
