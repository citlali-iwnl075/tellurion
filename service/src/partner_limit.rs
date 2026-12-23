//! S228: quota-exhausted partner holds.
//!
//! The JS worker classifies a failed run: when the provider reported a usage / rate limit,
//! the failed update carries `limit:{resetsAt: ms|null}` (raw error text is never sent to
//! the service). The service resolves the hold time from that single value:
//! - `resetsAt` in the future and at most 8 days ahead → that instant;
//! - `null`, already past, or more than 8 days ahead → now + 5 hours.
//!
//! Then:
//! - `partner_limit.limited_until` records the hold (ms epoch);
//! - the failed run goes back to `queued` (the message is neither failed nor dropped);
//! - one `kind='system'` notice is inserted into the channel: `"{name}额度用完，HH:MM 后继续"`;
//! - `dispatch::claim` skips the partner while `limited_until + GRACE_MS` is still in the
//!   future; the existing claim tick releases the queue automatically once that time has
//!   passed (the guaranteed fallback; no extra timer thread);
//! - `peer_dispatch` skips the partner while the hold is active (auto selection), while a
//!   named send still queues the message and reports `limitedUntil`.

use chrono::{Local, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::activity;
use crate::wire::ActivityPhase;
use crate::{Error, Result};

/// The program-side fallback release: 10 minutes after the recorded reset time.
pub(crate) const GRACE_MS: i64 = 10 * 60 * 1000;
/// When the JS side has no usable reset time, assume 5 hours from now.
pub(crate) const FALLBACK_MS: i64 = 5 * 60 * 60 * 1000;
/// A reset time further than 8 days ahead is treated as unusable (fallback 5 hours).
pub(crate) const MAX_HORIZON_MS: i64 = 8 * 24 * 60 * 60 * 1000;

/// Resolved quota hold.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct QuotaLimit {
    /// Reset time in ms since the Unix epoch.
    pub(crate) until: i64,
    /// Local `HH:MM` label used in the channel notice.
    pub(crate) hhmm: String,
}

/// Returns the recorded `limited_until` while the partner is still held, i.e.
/// `limited_until + GRACE_MS > now`. Once the grace has passed the hold is over.
pub(crate) fn hold_until_tx(tx: &Connection, partner_id: &str, now: i64) -> Result<Option<i64>> {
    let until: Option<i64> = tx
        .query_row(
            "SELECT limited_until FROM partner_limit WHERE partner_id=?1",
            [partner_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(until.filter(|&until| until.saturating_add(GRACE_MS) > now))
}

/// S248 中7: current `(limited_until, version)` for a partner, ignoring the grace window.
pub(crate) fn current_tx(tx: &Connection, partner_id: &str) -> Result<Option<(i64, i64)>> {
    Ok(tx
        .query_row(
            "SELECT limited_until, version FROM partner_limit WHERE partner_id=?1",
            [partner_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// S248 中7: snapshot every partner's hold version when a duty wake starts. Stored on the
/// `duty_wake` row so an explicit wake can only release the exact hold it observed.
pub(crate) fn snapshot_tx(tx: &Connection) -> Result<String> {
    let mut stmt = tx.prepare(
        "SELECT partner_id, limited_until, version FROM partner_limit ORDER BY partner_id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    let mut map = serde_json::Map::new();
    for row in rows {
        let (partner_id, until, version) = row?;
        map.insert(
            partner_id,
            serde_json::json!({ "until": until, "version": version }),
        );
    }
    Ok(serde_json::Value::Object(map).to_string())
}

/// S248 中7: reads one partner's entry out of a recorded wake snapshot.
pub(crate) fn snapshot_entry(snapshot: Option<&str>, partner_id: &str) -> Option<(i64, i64)> {
    let value: serde_json::Value = serde_json::from_str(snapshot?).ok()?;
    let entry = value.get(partner_id)?;
    Some((
        entry.get("until")?.as_i64()?,
        entry.get("version")?.as_i64()?,
    ))
}

/// S404: one partner that is waiting for its quota right now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hold {
    pub partner_id: String,
    pub until: i64,
    pub version: i64,
}

/// S404: the exact hold the desktop read before the user changed the account.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Release {
    partner_id: String,
    until: i64,
    version: i64,
}

/// S404: every active hold, for the desktop main process only.
pub fn holds(db: &mut Connection) -> Result<Vec<Hold>> {
    let now = crate::dispatch::now(db)?;
    let mut stmt = db.prepare(
        "SELECT partner_id, limited_until, version FROM partner_limit
         WHERE limited_until + ?1 > ?2 ORDER BY partner_id",
    )?;
    let rows = stmt.query_map(params![GRACE_MS, now], |r| {
        Ok(Hold {
            partner_id: r.get(0)?,
            until: r.get(1)?,
            version: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// S404: the user moved this partner to another account, so the old account's hold no longer
/// applies. A hold that changed since it was read belongs to a newer failure and stays.
pub fn release(db: &mut Connection, req: Release) -> Result<bool> {
    Ok(db.execute(
        "DELETE FROM partner_limit WHERE partner_id=?1 AND limited_until=?2 AND version=?3",
        params![req.partner_id, req.until, req.version],
    )? == 1)
}

/// Resolves the hold from the JS-provided `limit.resetsAt`: usable when it is in the
/// future and at most 8 days ahead, otherwise now + 5 hours.
pub(crate) fn resolve_limit(resets_at: Option<i64>, now: i64) -> QuotaLimit {
    let until = match resets_at {
        Some(ms) if ms > now && ms <= now.saturating_add(MAX_HORIZON_MS) => ms,
        _ => now.saturating_add(FALLBACK_MS),
    };
    QuotaLimit {
        until,
        hhmm: utc_to_local_hhmm(until),
    }
}

/// Applies the hold when a run fails with a quota limit: upserts `partner_limit`, puts the run
/// back in the queue (lane snapshot becomes `queued`) and inserts the channel notice.
pub(crate) fn on_quota_failed_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    partner_id: &str,
    run_id: &str,
    resets_at: Option<i64>,
    now: i64,
) -> Result<()> {
    let limit = resolve_limit(resets_at, now);
    // S248 中7: bump the hold version on every quota failure and use the *merged* reset time
    // (MAX of the old and new hold) for the channel notice, not just this round's value.
    let merged_until: i64 = tx.query_row(
        "INSERT INTO partner_limit(partner_id, limited_until, updated_at, version)
         VALUES (?1, ?2, ?3, 1)
         ON CONFLICT(partner_id) DO UPDATE SET
             limited_until = MAX(limited_until, excluded.limited_until),
             updated_at = excluded.updated_at,
             version = version + 1
         RETURNING limited_until",
        params![partner_id, limit.until, now],
        |r| r.get(0),
    )?;

    requeue_tx(tx, channel_id, partner_id, run_id, now)?;

    let name = crate::peer_dispatch::partner_display(tx, channel_id, partner_id);
    let text = format!("{}额度用完，{} 后继续", name, utc_to_local_hhmm(merged_until));
    let chain_id: Option<String> = tx
        .query_row("SELECT chain_id FROM run WHERE id=?1", [run_id], |r| {
            r.get(0)
        })
        .optional()?
        .flatten();
    crate::peer_dispatch::insert_system_notice_tx(
        tx,
        channel_id,
        &text,
        None,
        chain_id.as_deref(),
        now,
    )?;
    // S236: record a `limit_hit` trigger event for the duty model.
    crate::duty::on_limit_hit_tx(tx, channel_id, partner_id, now)?;
    Ok(())
}

/// Puts a running run back in the queue. S404: used alone when the run failed on an account the
/// partner no longer uses; the current account has not hit any limit, so nothing is held.
pub(crate) fn requeue_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    partner_id: &str,
    run_id: &str,
    now: i64,
) -> Result<()> {
    // The run was 'running'; put it back at the head of the partner's queue.
    let changed = tx.execute(
        "UPDATE run SET status='queued' WHERE id=?1 AND status='running'",
        [run_id],
    )?;
    if changed != 1 {
        return Err(Error::Storage);
    }

    let mut state = activity::lane(tx, channel_id, partner_id)?;
    let (first_run, first_message) = activity::head(tx, channel_id, partner_id)?;
    state.phase = ActivityPhase::Queued;
    state.run_id = Some(first_run);
    state.message_id = Some(first_message);
    state.busy_since = None;
    state.thinking_seconds = 0;
    state.steps.clear();
    activity::publish(tx, state, now)?;
    Ok(())
}

fn utc_to_local_hhmm(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.with_timezone(&Local).format("%H:%M").to_string(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{self, Job, Update, UpdateLimit};
    use crate::peer_dispatch::{self, SendOutcome};
    use crate::wire::{SendMessage, TeamSend};
    use chrono::DateTime;
    use rusqlite::params;
    use uuid::Uuid;

    /// 2026-12-19 02:00:00 UTC = 10:00 Asia/Taipei.
    const NOW: i64 = 1_797_645_600_000;
    const CH: &str = "general";

    #[test]
    fn future_reset_time_is_used_as_is() {
        let resets_at = NOW + 2 * 3600 * 1000 + 50 * 60 * 1000;
        let limit = resolve_limit(Some(resets_at), NOW);
        assert_eq!(limit.until, resets_at);
        let expected = Utc
            .timestamp_millis_opt(resets_at)
            .unwrap()
            .with_timezone(&Local)
            .format("%H:%M")
            .to_string();
        assert_eq!(limit.hhmm, expected);
        assert_eq!(limit.hhmm.len(), 5);
    }

    #[test]
    fn null_reset_time_falls_back_to_five_hours() {
        let limit = resolve_limit(None, NOW);
        assert_eq!(limit.until, NOW + FALLBACK_MS);
        assert_eq!(limit.hhmm, utc_to_local_hhmm(NOW + FALLBACK_MS));
    }

    #[test]
    fn past_or_now_reset_time_falls_back_to_five_hours() {
        assert_eq!(resolve_limit(Some(NOW), NOW).until, NOW + FALLBACK_MS);
        assert_eq!(
            resolve_limit(Some(NOW - 60_000), NOW).until,
            NOW + FALLBACK_MS
        );
        assert_eq!(resolve_limit(Some(i64::MIN), NOW).until, NOW + FALLBACK_MS);
    }

    #[test]
    fn reset_beyond_eight_days_falls_back_to_five_hours() {
        assert_eq!(
            resolve_limit(Some(NOW + MAX_HORIZON_MS), NOW).until,
            NOW + MAX_HORIZON_MS
        );
        assert_eq!(
            resolve_limit(Some(NOW + MAX_HORIZON_MS + 1), NOW).until,
            NOW + FALLBACK_MS
        );
        assert_eq!(resolve_limit(Some(i64::MAX), NOW).until, NOW + FALLBACK_MS);
    }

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

    fn claim_one(conn: &mut Connection) -> Job {
        dispatch::claim(conn).unwrap().expect("a queued run")
    }

    fn failed_limit(resets_at: Option<i64>) -> Update {
        Update {
            phase: ActivityPhase::Failed,
            steps: vec![],
            text: None,
            model: None,
            billing: None,
            input: None,
            output: None,
            cache_read: None,
            peer_mentions: false,
            limit: Some(UpdateLimit {
                resets_at,
                account_changed: false,
            }),
        }
    }

    fn failed_plain() -> Update {
        Update {
            phase: ActivityPhase::Failed,
            steps: vec![],
            text: None,
            model: None,
            billing: None,
            input: None,
            output: None,
            cache_read: None,
            limit: None,
            peer_mentions: false,
        }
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

    fn raw_send(conn: &mut Connection, input: &TeamSend, now: i64) -> SendOutcome {
        let tx = conn.transaction().unwrap();
        let outcome = peer_dispatch::send(&tx, input, now).unwrap();
        tx.commit().unwrap();
        outcome
    }

    fn picked_id(outcome: SendOutcome) -> Option<String> {
        match outcome {
            SendOutcome::Done(result) => result.picked.map(|p| p.partner_id),
            SendOutcome::Refused { code, status, .. } => {
                panic!("expected Done, got refusal {code} {status}")
            }
        }
    }

    #[test]
    fn quota_limit_requeues_notices_and_holds_until_reset_plus_grace() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run);

        let now = dispatch::now(&conn).unwrap();
        let target = now + 2 * 3600 * 1000;
        dispatch::update(&mut conn, &run, failed_limit(Some(target))).unwrap();

        // The run is back in the queue, not failed.
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "queued");
        let until: i64 = conn
            .query_row(
                "SELECT limited_until FROM partner_limit WHERE partner_id='claude'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(until, target);
        assert_eq!(hold_until_tx(&conn, "claude", now).unwrap(), Some(target));

        // Exactly one system notice: "<name>额度用完，HH:MM 后继续". No failure notice / report run.
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE channel_id=?1",
                [CH]
            ),
            2
        );
        let (text, kind): (String, String) = conn
            .query_row(
                "SELECT text, kind FROM message WHERE channel_id=?1 ORDER BY rowid DESC LIMIT 1",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(kind, "system");
        let hhmm = DateTime::from_timestamp_millis(until)
            .unwrap()
            .with_timezone(&Local)
            .format("%H:%M")
            .to_string();
        assert_eq!(text, format!("Claude额度用完，{hhmm} 后继续"));

        // The lane shows the queued run again.
        let lane = crate::activity::lane(&conn, CH, "claude").unwrap();
        assert!(matches!(lane.phase, ActivityPhase::Queued));
        assert_eq!(lane.run_id.as_deref(), Some(run.as_str()));

        // Held while `limited_until + 10 minutes` has not passed yet.
        assert!(dispatch::claim(&mut conn).unwrap().is_none());
        let real_now = dispatch::now(&conn).unwrap();
        conn.execute(
            "UPDATE partner_limit SET limited_until=?1 WHERE partner_id='claude'",
            params![real_now - GRACE_MS + 60_000],
        )
        .unwrap();
        assert!(dispatch::claim(&mut conn).unwrap().is_none());
        assert!(hold_until_tx(&conn, "claude", real_now).unwrap().is_some());

        // Once the 10-minute grace has elapsed the normal dispatch tick claims it again.
        conn.execute(
            "UPDATE partner_limit SET limited_until=?1 WHERE partner_id='claude'",
            params![real_now - GRACE_MS - 1],
        )
        .unwrap();
        assert!(hold_until_tx(&conn, "claude", real_now).unwrap().is_none());
        let released = dispatch::claim(&mut conn)
            .unwrap()
            .expect("claim after grace");
        assert_eq!(released.run_id, run);
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "running");
    }

    #[test]
    fn limit_without_reset_time_falls_back_to_five_hours() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("gemini"), "hi", NOW);
        claim_one(&mut conn);
        let before = dispatch::now(&conn).unwrap();
        dispatch::update(&mut conn, &run, failed_limit(None)).unwrap();
        let until: i64 = conn
            .query_row(
                "SELECT limited_until FROM partner_limit WHERE partner_id='gemini'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let delta = until - before;
        assert!(
            delta >= FALLBACK_MS - 5_000 && delta <= FALLBACK_MS + 10_000,
            "delta={delta}"
        );
        let last: String = conn
            .query_row(
                "SELECT text FROM message WHERE channel_id=?1 ORDER BY rowid DESC LIMIT 1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert!(last.starts_with("Gemini额度用完，"));
        assert!(last.ends_with(" 后继续"));
    }

    #[test]
    fn limit_on_non_failed_phase_is_invalid() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);
        let update = Update {
            phase: ActivityPhase::Running,
            steps: vec![],
            text: None,
            model: None,
            billing: None,
            input: None,
            output: None,
            cache_read: None,
            peer_mentions: false,
            limit: Some(UpdateLimit {
                resets_at: Some(NOW + 3_600_000),
                account_changed: false,
            }),
        };
        let err = dispatch::update(&mut conn, &run, update)
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(err, Error::Invalid));
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM partner_limit", params![]),
            0
        );
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "running");
    }

    #[test]
    fn non_quota_failure_still_settles_as_failed() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);
        dispatch::update(&mut conn, &run, failed_plain()).unwrap();
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "failed");
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM partner_limit", params![]),
            0
        );
    }

    #[test]
    fn auto_send_skips_held_partner_but_named_send_queues_with_limited_until() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);
        let until = NOW + 3_600_000;
        for partner in ["gemini", "deepseek"] {
            conn.execute(
                "INSERT INTO partner_limit(partner_id, limited_until, updated_at) VALUES(?1, ?2, ?3)",
                params![partner, until, NOW],
            )
            .unwrap();
        }

        // auto only sees codex: gemini / deepseek are held, claude is the sender.
        let picked = picked_id(raw_send(
            &mut conn,
            &sample(&run, "claude", "auto"),
            NOW + 1_000,
        ));
        assert_eq!(picked.as_deref(), Some("codex"));
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run r JOIN message m ON m.id=r.message_id
                 WHERE r.partner_id='codex' AND r.status='queued' AND m.channel_id=?1",
                [CH]
            ),
            1
        );

        // Naming the held partner still queues the message; the result carries limited_until.
        let mut named = sample(&run, "claude", "Gemini");
        named.message = "please pick this up".to_owned();
        match raw_send(&mut conn, &named, NOW + 2_000) {
            SendOutcome::Done(result) => {
                assert_eq!(result.queued.len(), 1);
                assert_eq!(result.queued[0].partner_id, "gemini");
                assert!(result.picked.is_none());
                assert_eq!(result.limited_until, Some(until));
            }
            SendOutcome::Refused { code, status, .. } => {
                panic!("expected queued, got {code} {status}")
            }
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run r JOIN message m ON m.id=r.message_id
                 WHERE r.partner_id='gemini' AND r.status='queued' AND m.channel_id=?1",
                [CH]
            ),
            1
        );

        // Naming a free partner carries no limited_until.
        match raw_send(&mut conn, &sample(&run, "claude", "codex"), NOW + 3_000) {
            SendOutcome::Done(result) => {
                assert_eq!(result.queued.len(), 1);
                assert_eq!(result.limited_until, None);
            }
            SendOutcome::Refused { code, status, .. } => {
                panic!("expected queued, got {code} {status}")
            }
        }
    }

    #[test]
    fn auto_send_skips_partner_waiting_on_same_chain() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);

        // Three other members: each auto send queues one, and the next auto send from the
        // same run (same chain) must not pick anyone already awaiting a report on that chain.
        let mut picked = Vec::new();
        for i in 0..3 {
            let next = picked_id(raw_send(
                &mut conn,
                &sample(&run, "claude", "auto"),
                NOW + 1_000 + i * 1_000,
            ))
            .expect("a picked partner");
            assert!(!picked.contains(&next), "picked {next} twice: {picked:?}");
            picked.push(next);
        }
        assert_eq!(picked.len(), 3);

        // Everyone else is now waiting on the chain: auto has no free partner.
        match raw_send(&mut conn, &sample(&run, "claude", "auto"), NOW + 5_000) {
            SendOutcome::Refused { code, status, .. } => {
                assert_eq!((code, status), ("NO_FREE_PARTNER", 409));
            }
            SendOutcome::Done(result) => {
                panic!("expected refusal, got {} queued", result.queued.len())
            }
        }
    }

    #[test]
    fn merged_hold_keeps_later_reset_and_bumps_version() {
        let mut conn = db();
        let run1 = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run1);
        let now = dispatch::now(&conn).unwrap();
        let later = now + 3 * 3600 * 1000;
        let earlier = now + 3600 * 1000;
        dispatch::update(&mut conn, &run1, failed_limit(Some(later))).unwrap();

        // A second quota failure reports an earlier reset time; the hold keeps the later one.
        let run2 = user_msg_at(&mut conn, CH, Some("claude"), "again", NOW + 1_000);
        conn.execute("UPDATE run SET status='running' WHERE id=?1", [&run2])
            .unwrap();
        let tx = conn.transaction().unwrap();
        on_quota_failed_tx(&tx, CH, "claude", &run2, Some(earlier), NOW + 2_000).unwrap();
        tx.commit().unwrap();

        let (until, version): (i64, i64) = conn
            .query_row(
                "SELECT limited_until, version FROM partner_limit WHERE partner_id='claude'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(until, later);
        assert_eq!(version, 2);
        assert_eq!(current_tx(&conn, "claude").unwrap(), Some((later, 2)));
        // The notice shows the merged (later) reset time, not this round's earlier one.
        let text: String = conn
            .query_row(
                "SELECT text FROM message WHERE channel_id=?1 AND kind='system'
                 ORDER BY rowid DESC LIMIT 1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            text,
            format!("Claude额度用完，{} 后继续", utc_to_local_hhmm(later))
        );
        // Snapshot helpers round-trip the observed version.
        let snap = snapshot_tx(&conn).unwrap();
        assert_eq!(snapshot_entry(Some(&snap), "claude"), Some((later, 2)));
        assert_eq!(snapshot_entry(Some(&snap), "gemini"), None);
    }

    #[test]
    fn switching_accounts_releases_only_the_hold_that_was_read() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);
        let until = dispatch::now(&conn).unwrap() + 3_600_000;
        dispatch::update(&mut conn, &run, failed_limit(Some(until))).unwrap();
        let read = holds(&mut conn).unwrap();
        assert_eq!(
            read,
            vec![Hold {
                partner_id: "claude".into(),
                until,
                version: 1
            }]
        );
        let ask = |version| Release {
            partner_id: "claude".into(),
            until,
            version,
        };
        assert!(!release(&mut conn, ask(2)).unwrap());
        assert!(dispatch::claim(&mut conn).unwrap().is_none());
        assert!(release(&mut conn, ask(1)).unwrap());
        assert!(holds(&mut conn).unwrap().is_empty());
        // The waiting message goes out at once instead of at the old account's reset time.
        assert_eq!(claim_one(&mut conn).run_id, run);
    }

    #[test]
    fn a_run_from_the_previous_account_is_requeued_without_a_hold() {
        let mut conn = db();
        let run = user_msg_at(&mut conn, CH, Some("claude"), "hi", NOW);
        claim_one(&mut conn);
        let mut update = failed_limit(None);
        update.limit.as_mut().unwrap().account_changed = true;
        dispatch::update(&mut conn, &run, update).unwrap();
        assert!(holds(&mut conn).unwrap().is_empty());
        // No "quota used up" notice either.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message WHERE kind='system'", []), 0);
        assert_eq!(claim_one(&mut conn).run_id, run);
    }
}
