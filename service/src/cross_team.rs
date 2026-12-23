//! S216 (#123 B2): internal cross-team message route (research/cross-team-message.md §3.4, §4.1).
//!
//! `POST /v1/internal/cross-team/send` lets a partner, from one of its own runs, leave a
//! message in another team's team channel (`kind='cross_team'`) and optionally wake one
//! active member of that team by display name. Everything — validation, loop / rate limits,
//! the `message` + `cross_team_message` inserts, the optional recipient + queued run and the
//! `MessageCreated` event — happens inside the single SQLite write transaction the caller
//! opens, so either all of it lands or none of it does.

use axum::Json;
use axum::extract::State;
use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::http::{App, Body, parse};
use crate::wire::{CrossTeamResult, CrossTeamSend};
use crate::{Error, Result, activity, commands::Change, dispatch};

/// Mirrors the main-process broker limits (app/src/main/crossTeam/broker.ts).
pub(crate) const MESSAGE_MAX_CHARS: usize = 2000;
pub(crate) const PARTNER_NAME_MAX_CHARS: usize = 64;
pub(crate) const ID_MAX_LEN: usize = 64;
/// 10-minute sliding window on `created_at` (milliseconds, same clock as `dispatch::now`).
pub(crate) const WINDOW_MS: i64 = 10 * 60 * 1000;
pub(crate) const MAX_TEAM_PER_WINDOW: i64 = 20;
pub(crate) const MAX_PAIR_PER_WINDOW: i64 = 10;
/// Per source run, total (not windowed): the same run may send at most two cross-team
/// messages ever.
pub(crate) const MAX_PER_RUN: i64 = 2;
/// A message whose trigger is itself a cross-team message gets hop = parent.hop + 1;
/// anything above this is refused with LOOP_LIMIT before anything is written.
pub(crate) const MAX_HOP: i64 = 2;

fn is_valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= ID_MAX_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// POST /v1/internal/cross-team/send (bearer-protected, main-process broker only).
pub(crate) async fn send_http(
    State(app): State<App>,
    body: Body<CrossTeamSend>,
) -> Result<Json<CrossTeamResult>> {
    let input = parse(body)?;
    app.db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            let tx = db.transaction()?;
            let result = send(&tx, &input, now)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map(Json)
}

/// The whole cross-team send, inside the caller's write transaction.
pub(crate) fn send(
    tx: &Transaction<'_>,
    input: &CrossTeamSend,
    now: i64,
) -> Result<CrossTeamResult> {
    // ---- shape: ids, text (1..=2000 chars after trim), optional display name (trim, <= 64) ----
    if !is_valid_id(&input.run_id)
        || !is_valid_id(&input.channel_id)
        || !is_valid_id(&input.partner_id)
        || !is_valid_id(&input.target_team_id)
    {
        return Err(Error::Invalid);
    }
    let text = input.message.trim();
    if text.is_empty() || text.chars().count() > MESSAGE_MAX_CHARS {
        return Err(Error::Invalid);
    }
    let wanted_name = match input.to_partner_name.as_deref() {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.chars().count() > PARTNER_NAME_MAX_CHARS
                || trimmed.chars().any(char::is_control)
            {
                return Err(Error::Invalid);
            }
            // Case-insensitive exact match after trimming both sides.
            Some(trimmed.to_lowercase())
        }
    };

    // Check the live run and its original message in this transaction, before any
    // target lookup or side effect. Membership alone cannot identify the source channel.
    let run: Option<(String, Option<String>, bool)> = tx
        .query_row(
            "SELECT m.id, r.chain_id, r.status='running' AND m.channel_id=?2 AND r.partner_id=?3
             FROM run r JOIN message m ON m.id=r.message_id WHERE r.id=?1",
            params![input.run_id, input.channel_id, input.partner_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((trigger_message_id, local_chain, sender_matches)) = run else {
        return Err(Error::Missing);
    };
    if !sender_matches {
        return Err(Error::Invalid);
    }

    // ---- source channel: a team channel, and the sender is an active member of its team ----
    let source: Option<(String, String)> = tx
        .query_row(
            "SELECT t.id,t.name FROM channel c JOIN team t ON t.id=c.team_id
             WHERE c.id=?1 AND c.kind='team' AND t.archived=0",
            [&input.channel_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((source_team_id, source_team_name)) = source else {
        return Err(Error::Invalid);
    };
    let is_member: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM active_member WHERE team_id=?1 AND partner_id=?2",
            params![source_team_id, input.partner_id],
            |r| r.get(0),
        )
        .optional()?;
    if is_member.is_none() {
        return Err(Error::Invalid);
    }
    // Snapshot the sender's display name now (team nickname first, then partner name, then id).
    let source_partner_name =
        crate::commands::team_partner_name(tx, &source_team_id, &input.partner_id)?;
    let avatar: String = tx
        .query_row(
            "SELECT avatar FROM partner WHERE id=?",
            [&input.partner_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Invalid)?;

    // ---- target team: exists, is not the source team, has exactly one team channel ----
    if input.target_team_id == source_team_id {
        return Err(Error::SameTeam);
    }
    let target_team_name: Option<String> = tx
        .query_row(
            "SELECT name FROM team WHERE id=? AND archived=0",
            [&input.target_team_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(target_team_name) = target_team_name else {
        return Err(Error::TargetNotFound);
    };
    let target_channel_id: Option<String> = tx
        .query_row(
            "SELECT id FROM live_channel WHERE team_id=?1 AND kind='team' ORDER BY id LIMIT 1",
            [&input.target_team_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(target_channel_id) = target_channel_id else {
        return Err(Error::TargetNotFound);
    };

    // ---- optional wake target: display-name exact match among the target team's active members ----
    let mut woke: Option<(String, String)> = None; // (target partner id, display name snapshot)
    if let Some(wanted) = wanted_name.as_deref() {
        let mut hits: Vec<(String, String)> = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT a.partner_id,
                        COALESCE(NULLIF(TRIM(m.nickname),''), NULLIF(TRIM(p.name),''), p.id)
                 FROM active_member a JOIN partner p ON p.id=a.partner_id
                 LEFT JOIN membership m ON m.team_id=a.team_id AND m.partner_id=a.partner_id
                 WHERE a.team_id=?1",
            )?;
            let rows = stmt.query_map([&input.target_team_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (id, name) = row?;
                let display: String = name
                    .chars()
                    .map(|c| if c.is_control() { ' ' } else { c })
                    .collect();
                if display.trim().to_lowercase() == wanted {
                    hits.push((id, display.trim().to_string()));
                }
            }
        }
        // No match OR more than one member with the same display name: never guess.
        if hits.len() != 1 {
            return Err(Error::TargetPartnerNotFound);
        }
        let (target_partner_id, display) = hits.remove(0);
        if target_partner_id == input.partner_id {
            return Err(Error::SamePartner);
        }
        woke = Some((target_partner_id, display));
    }

    // A dispatch or report keeps the local chain of the original cross-team wake.
    // Follow that exact chain, never the most recent message in the team or channel.
    let parent: Option<(String, i64)> = tx
        .query_row(
            "SELECT x.chain_id, x.hop FROM cross_team_message x
             WHERE x.target_channel_id=?1 AND (x.message_id=?2 OR x.message_id IN (
                 SELECT message_id FROM run WHERE chain_id=?3
             )) ORDER BY x.hop DESC LIMIT 1",
            params![input.channel_id, trigger_message_id, local_chain],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let message_id = Uuid::new_v4().to_string();
    let (chain_id, hop) = match parent {
        Some((chain, hop)) => (chain, hop.saturating_add(1)),
        None => (message_id.clone(), 1),
    };
    if hop > MAX_HOP {
        return Err(Error::LoopLimit);
    }

    // A note costs a hop but no run. A wake must fit before writing the target event.
    let prior_rounds: i64 = if woke.is_none() {
        0
    } else if let Some(local) = local_chain {
        tx.query_row(
            "SELECT rounds FROM peer_chain WHERE id=?1 AND channel_id=?2 AND ended_at IS NULL",
            params![local, input.channel_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::LoopLimit)?
    } else {
        // A pre-chain source still consumed its entire first round of recipients.
        tx.query_row(
            "SELECT COUNT(*) FROM run WHERE message_id=?",
            [&trigger_message_id],
            |r| r.get(0),
        )?
    };
    if prior_rounds >= crate::peer_dispatch::MAX_CHAIN_ROUNDS {
        return Err(Error::LoopLimit);
    }

    // ---- rate limits (all read from cross_team_message, i.e. persisted across restarts) ----
    let since = now.saturating_sub(WINDOW_MS);
    let team_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM cross_usage WHERE source_team_id=?1 AND created_at>?2",
        params![source_team_id, since],
        |r| r.get(0),
    )?;
    if team_count >= MAX_TEAM_PER_WINDOW {
        return Err(Error::RateLimited);
    }
    let pair_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM cross_usage
         WHERE source_team_id=?1 AND target_team_id=?2 AND created_at>?3",
        params![source_team_id, input.target_team_id, since],
        |r| r.get(0),
    )?;
    if pair_count >= MAX_PAIR_PER_WINDOW {
        return Err(Error::RateLimited);
    }
    let run_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM cross_usage WHERE source_run_id=?1",
        params![input.run_id],
        |r| r.get(0),
    )?;
    if run_count >= MAX_PER_RUN {
        return Err(Error::RateLimited);
    }

    // ---- write: event (bumps channel_seq) -> message -> cross_team_message -> optional wake ----
    Change::Message(&target_channel_id, &message_id).append(tx, now, None)?;
    let inserted = tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
         SELECT ?1,c.id,c.channel_seq,?2,?3,?4,?5,'desktop',?6,?7,'cross_team'
         FROM channel c WHERE c.id=?8",
        params![
            message_id,
            format!("cross-team:{message_id}"),
            input.partner_id,
            source_partner_name,
            avatar,
            text,
            now,
            target_channel_id
        ],
    )?;
    if inserted != 1 {
        // The channel was read in this same transaction, so this is unreachable in practice.
        return Err(Error::Missing);
    }
    let target_partner_id = woke.as_ref().map(|(id, _)| id.clone());
    tx.execute(
        "INSERT INTO cross_team_message(message_id,source_run_id,source_channel_id,source_team_id,
         source_team_name,source_partner_id,source_partner_name,target_team_id,target_channel_id,
         target_partner_id,chain_id,hop,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            message_id,
            input.run_id,
            input.channel_id,
            source_team_id,
            source_team_name,
            input.partner_id,
            source_partner_name,
            input.target_team_id,
            target_channel_id,
            target_partner_id,
            chain_id,
            hop,
            now
        ],
    )?;
    if let Some((target_partner_id, _)) = woke.as_ref() {
        // Same transaction: one recipient + one queued run for the woken partner only.
        activity::route(
            tx,
            &target_channel_id,
            &message_id,
            Some(std::slice::from_ref(target_partner_id)),
            now,
        )?;
        crate::peer_dispatch::open_chain_with_prior_rounds_tx(
            tx,
            &target_channel_id,
            &message_id,
            now,
            prior_rounds,
        )?
        .ok_or(Error::Storage)?;
    }

    let (woke, woke_partner_name) = match woke {
        Some((_, display)) => (true, Some(display)),
        None => (false, None),
    };
    Ok(CrossTeamResult {
        team_id: input.target_team_id.clone(),
        team_name: target_team_name,
        hop,
        woke,
        woke_partner_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const NOW: i64 = 1_800_000_000_000;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        // Target team B: members claude + gemini (demo participants with distinct names).
        conn.execute_batch(
            "INSERT INTO team(id,device_id,name) VALUES('team-b','desktop','Team B');
             INSERT INTO channel(id,team_id,name,kind) VALUES('channel-b','team-b','Team B','team');
             INSERT INTO membership(team_id,partner_id) VALUES('team-b','claude'),('team-b','gemini');
             INSERT INTO team(id,device_id,name) VALUES('team-c','desktop','Team C');
             INSERT INTO channel(id,team_id,name,kind) VALUES('channel-c','team-c','Team C','team');
             INSERT INTO membership(team_id,partner_id) VALUES('team-c','deepseek');
             INSERT INTO team(id,device_id,name) VALUES('team-d','desktop','Team D');
             INSERT INTO channel(id,team_id,name,kind) VALUES('channel-d','team-d','Team D','team');
             INSERT INTO membership(team_id,partner_id) VALUES('team-d','codex');",
        )
        .unwrap();
        conn
    }

    fn trigger_run(
        conn: &mut Connection,
        channel: &str,
        partner: &str,
        kind: &str,
    ) -> (String, String) {
        let (run_id, mid) = queue_run(conn, channel, partner, kind);
        // Independent fixtures for rate-limit tests can share the same partner lane.
        conn.execute("UPDATE run SET status='running' WHERE id=?", [&run_id])
            .unwrap();
        (run_id, mid)
    }

    /// Inserts a normal message in `channel` and queues `partner` for it via the real
    /// activity::route path, returning (run_id, message_id).
    fn queue_run(
        conn: &mut Connection,
        channel: &str,
        partner: &str,
        kind: &str,
    ) -> (String, String) {
        let tx = conn.transaction().unwrap();
        let (run_id, message_id) = {
            let mid = Uuid::new_v4().to_string();
            Change::Message(channel, &mid)
                .append(&tx, NOW, None)
                .unwrap();
            let n = tx
                .execute(
                    "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
                     SELECT ?1,c.id,c.channel_seq,?2,'owner','Owner','user','desktop','trigger',?3,?4
                     FROM channel c WHERE c.id=?5",
                    params![mid, format!("req-{mid}"), NOW, kind, channel],
                )
                .unwrap();
            assert_eq!(n, 1);
            activity::route(&tx, channel, &mid, Some(&[partner.to_string()]), NOW).unwrap();
            let rid: String = tx
                .query_row("SELECT id FROM run WHERE message_id=?", [&mid], |r| {
                    r.get(0)
                })
                .unwrap();
            (rid, mid)
        };
        tx.commit().unwrap();
        (run_id, message_id)
    }

    #[allow(clippy::too_many_arguments)]
    fn send_one(
        conn: &mut Connection,
        run_id: &str,
        channel: &str,
        partner: &str,
        target: &str,
        text: &str,
        to: Option<&str>,
        now: i64,
    ) -> Result<CrossTeamResult> {
        let tx = conn.transaction().unwrap();
        let input = CrossTeamSend {
            run_id: run_id.to_string(),
            channel_id: channel.to_string(),
            partner_id: partner.to_string(),
            target_team_id: target.to_string(),
            message: text.to_string(),
            to_partner_name: to.map(str::to_string),
        };
        let out = send(&tx, &input, now);
        if out.is_ok() {
            tx.commit().unwrap();
        }
        out
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    #[allow(clippy::type_complexity)]
    fn leaves_message_without_wake() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        let before_runs = count(&conn, "SELECT COUNT(*) FROM run");
        let before_events = count(&conn, "SELECT COUNT(*) FROM event");
        let out = send_one(
            &mut conn,
            &run,
            "general",
            "claude",
            "team-b",
            "  hello B  ",
            None,
            NOW,
        )
        .unwrap();
        assert_eq!(out.team_id, "team-b");
        assert_eq!(out.team_name, "Team B");
        assert_eq!(out.hop, 1);
        assert!(!out.woke);
        assert_eq!(out.woke_partner_name, None);

        let (mid, kind, author, author_name, text, seq_ok, target_partner, source_team, source_team_name, source_name, source_partner, hop, chain): (
            String, Option<String>, String, String, String, bool, Option<String>, String, String, String, String, i64, String,
        ) = conn
            .query_row(
                "SELECT m.id,m.kind,m.author_id,m.author_name,m.text,c.channel_seq=m.channel_seq,
                        ct.target_partner_id,ct.source_team_id,ct.source_team_name,ct.source_partner_name,
                        ct.source_partner_id,ct.hop,ct.chain_id
                 FROM message m JOIN channel c ON c.id=m.channel_id
                 JOIN cross_team_message ct ON ct.message_id=m.id WHERE m.kind='cross_team'",
                [],
                |r| {
                    Ok((
                        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
                        r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(kind.as_deref(), Some("cross_team"));
        assert_eq!(author, "claude");
        assert_eq!(author_name, "Claude");
        assert_eq!(text, "hello B");
        assert!(seq_ok);
        assert_eq!(target_partner, None);
        assert_eq!(source_team, "home");
        assert_eq!(source_team_name, "Tellurion");
        assert_eq!(source_name, "Claude");
        assert_eq!(source_partner, "claude");
        assert_eq!(hop, 1);
        assert_eq!(chain, mid);
        // No recipient and no new run for a message without toPartnerName.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run"), before_runs);
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM recipient WHERE message_id='{mid}'")
            ),
            0
        );
        // MessageCreated event emitted on the target channel; one row in cross_team_message.
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM event"),
            before_events + 1
        );
        assert_eq!(
            count(
                &conn,
                &format!(
                    "SELECT COUNT(*) FROM event WHERE entity_id='{mid}' AND channel_id='channel-b'"
                )
            ),
            1
        );
        // The wire read path attaches the snapshot to the message.
        let page = crate::db::messages(&conn, "channel-b", None, 10).unwrap();
        let m = page.items.iter().find(|m| m.id == mid).unwrap();
        let info = m
            .cross_team
            .as_ref()
            .expect("crossTeam present on cross_team message");
        assert_eq!(info.source_team_id, "home");
        assert_eq!(info.source_team_name, "Tellurion");
        assert_eq!(info.source_partner_id, "claude");
        assert_eq!(info.source_partner_name, "Claude");
        assert_eq!(info.target_partner_id, None);
        // A normal message has no crossTeam.
        let normal = crate::db::messages(&conn, "general", None, 10).unwrap();
        assert!(normal.items.iter().all(|m| m.cross_team.is_none()));
        assert!(
            normal
                .items
                .iter()
                .any(|m| m.kind.as_deref() != Some("cross_team"))
        );
    }

    #[test]
    fn wake_creates_exactly_one_recipient_and_one_queued_run() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        let runs_before = count(&conn, "SELECT COUNT(*) FROM run");
        let out = send_one(
            &mut conn,
            &run,
            "general",
            "claude",
            "team-b",
            "hi Gemini",
            Some("Gemini"),
            NOW,
        )
        .unwrap();
        assert!(out.woke);
        assert_eq!(out.woke_partner_name.as_deref(), Some("Gemini"));
        assert_eq!(out.hop, 1);

        let mid: String = conn
            .query_row(
                "SELECT message_id FROM cross_team_message WHERE target_partner_id='gemini'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM recipient WHERE message_id='{mid}'")
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                &format!(
                    "SELECT COUNT(*) FROM recipient WHERE message_id='{mid}' AND partner_id='gemini'"
                )
            ),
            1
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run"), runs_before + 1);
        let (rid, pid, status): (String, String, String) = conn
            .query_row(
                "SELECT id,partner_id,status FROM run WHERE message_id=?",
                [&mid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(pid, "gemini");
        assert_eq!(status, "queued");
        // The woken job carries the source snapshot (camelCase on the wire).
        let job = dispatch::claim(&mut conn)
            .unwrap()
            .expect("queued run claimed");
        assert_eq!(job.run_id, rid);
        assert_eq!(job.partner_id, "gemini");
        let jt = job.cross_team.as_ref().expect("job.crossTeam set");
        assert_eq!(jt.source_team_name, "Tellurion");
        assert_eq!(jt.source_partner_name, "Claude");
        let json = serde_json::to_value(&job).unwrap();
        assert_eq!(json["crossTeam"]["sourceTeamName"], "Tellurion");
        assert_eq!(json["crossTeam"]["sourcePartnerName"], "Claude");
        // A job woken by an ordinary message omits crossTeam (null).
        queue_run(&mut conn, "general", "codex", "text");
        let plain = dispatch::claim(&mut conn).unwrap().expect("ordinary job");
        assert_eq!(plain.partner_id, "codex");
        assert!(plain.cross_team.is_none());
        assert!(serde_json::to_value(&plain).unwrap()["crossTeam"].is_null());
    }

    #[test]
    fn wake_matches_nickname_first_and_trims_case() {
        let mut conn = db();
        conn.execute_batch("UPDATE membership SET nickname='  XiaoJi  ' WHERE team_id='team-b' AND partner_id='gemini';")
            .unwrap();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        let out = send_one(
            &mut conn,
            &run,
            "general",
            "claude",
            "team-b",
            "hi",
            Some("  xiaoji "),
            NOW,
        )
        .unwrap();
        assert!(out.woke);
        assert_eq!(out.woke_partner_name.as_deref(), Some("XiaoJi"));
        // Real name no longer matches once a team nickname is set.
        let (run2, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &run2,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("Gemini"),
                NOW
            ),
            Err(Error::TargetPartnerNotFound)
        ));
    }

    #[test]
    fn unknown_or_duplicate_display_name_is_target_partner_not_found() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        let before = count(&conn, "SELECT COUNT(*) FROM message");
        assert!(matches!(
            send_one(
                &mut conn,
                &run,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("Nobody"),
                NOW
            ),
            Err(Error::TargetPartnerNotFound)
        ));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), before);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cross_team_message"), 0);

        // Duplicate display name (case-insensitive) -> never guess.
        conn.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('claude2','desktop','anthropic','claude','anthropic');
             INSERT INTO membership(team_id,partner_id) VALUES('team-b','claude2');",
        )
        .unwrap();
        assert!(matches!(
            send_one(
                &mut conn,
                &run,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("CLAUDE"),
                NOW
            ),
            Err(Error::TargetPartnerNotFound)
        ));
    }

    #[test]
    fn same_partner_and_same_team_are_refused() {
        let mut conn = db();
        // claude is in team-b too, so writing to team-b with toPartnerName=Claude targets itself.
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &run,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("Claude"),
                NOW
            ),
            Err(Error::SamePartner)
        ));
        assert!(matches!(
            send_one(
                &mut conn, &run, "general", "claude", "home", "hi", None, NOW
            ),
            Err(Error::SameTeam)
        ));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cross_team_message"), 0);
    }

    #[test]
    fn unknown_run_or_target_or_mismatched_partner_is_refused() {
        let mut conn = db();
        let (claude_run, _) = trigger_run(&mut conn, "general", "claude", "text");
        let (codex_run, _) = trigger_run(&mut conn, "general", "codex", "text");
        // Run does not exist -> 404 NOT_FOUND (Error::Missing).
        assert!(matches!(
            send_one(
                &mut conn,
                "no-such-run",
                "general",
                "claude",
                "team-b",
                "hi",
                None,
                NOW
            ),
            Err(Error::Missing)
        ));
        // Run belongs to another partner -> INVALID.
        assert!(matches!(
            send_one(
                &mut conn, &codex_run, "general", "claude", "team-b", "hi", None, NOW
            ),
            Err(Error::Invalid)
        ));
        // Unknown target team -> TARGET_NOT_FOUND.
        assert!(matches!(
            send_one(
                &mut conn,
                &claude_run,
                "general",
                "claude",
                "no-such-team",
                "hi",
                None,
                NOW
            ),
            Err(Error::TargetNotFound)
        ));
        // A direct (non-team) channel -> INVALID.
        let (gemini_run, _) = trigger_run(&mut conn, "general", "gemini", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &gemini_run,
                "direct",
                "gemini",
                "team-b",
                "hi",
                None,
                NOW
            ),
            Err(Error::Invalid)
        ));
        // Team channel whose team the sender is not an active member of -> INVALID.
        assert!(matches!(
            send_one(
                &mut conn,
                &gemini_run,
                "lab",
                "gemini",
                "team-b",
                "hi",
                None,
                NOW
            ),
            Err(Error::Invalid)
        ));
        // A team channel + active member -> accepted (codex is in lab).
        let (lab_run, _) = trigger_run(&mut conn, "lab", "codex", "text");
        assert!(
            send_one(
                &mut conn, &lab_run, "lab", "codex", "team-b", "hi", None, NOW
            )
            .is_ok()
        );
        // Only the one accepted send wrote a row; every refused call wrote nothing.
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cross_team_message"), 1);
        assert!(
            send_one(
                &mut conn,
                &claude_run,
                "general",
                "claude",
                "team-b",
                "hi",
                None,
                NOW
            )
            .is_ok()
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cross_team_message"), 2);
    }

    fn assert_sender_rejected(conn: &mut Connection, run: &str, channel: &str, partner: &str) {
        // total_changes includes writes later rolled back. Even a wake must fail before
        // advancing a channel, consuming a rate-limit slot or publishing an event.
        let before = conn.total_changes();
        let result = send_one(
            conn,
            run,
            channel,
            partner,
            "team-c",
            "late",
            Some("DeepSeek"),
            NOW,
        );
        assert!(matches!(result, Err(Error::Invalid)));
        assert_eq!(conn.total_changes(), before);
    }

    #[test]
    fn only_running_senders_can_send() {
        let mut conn = db();
        let (run, _) = queue_run(&mut conn, "general", "claude", "text");
        assert_sender_rejected(&mut conn, &run, "general", "claude");
        assert_eq!(dispatch::claim(&mut conn).unwrap().unwrap().run_id, run);
        for status in ["interrupted", "completed", "failed"] {
            conn.execute("UPDATE run SET status=? WHERE id=?", params![status, run])
                .unwrap();
            assert_sender_rejected(&mut conn, &run, "general", "claude");
        }
    }

    #[test]
    fn sender_must_match_the_original_channel_partner_and_current_membership() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        // Claude belongs to both teams. Membership in B cannot authorize a run from home.
        assert_sender_rejected(&mut conn, &run, "channel-b", "claude");
        assert_sender_rejected(&mut conn, &run, "general", "codex");
        conn.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('home','claude')",
            [],
        )
        .unwrap();
        assert_sender_rejected(&mut conn, &run, "general", "claude");
    }

    #[test]
    fn invalid_shapes_are_refused() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        // Message: empty / whitespace-only / 2001 chars.
        assert!(matches!(
            send_one(
                &mut conn, &run, "general", "claude", "team-b", "   ", None, NOW
            ),
            Err(Error::Invalid)
        ));
        let too_long = "x".repeat(2001);
        assert!(matches!(
            send_one(
                &mut conn, &run, "general", "claude", "team-b", &too_long, None, NOW
            ),
            Err(Error::Invalid)
        ));
        let max = "字".repeat(2000);
        assert!(
            send_one(
                &mut conn, &run, "general", "claude", "team-b", &max, None, NOW
            )
            .is_ok()
        );
        // Blank/overlong/control-char toPartnerName.
        let (run2, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &run2,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("   "),
                NOW
            ),
            Err(Error::Invalid)
        ));
        let long_name = "n".repeat(65);
        assert!(matches!(
            send_one(
                &mut conn,
                &run2,
                "general",
                "claude",
                "team-b",
                "hi",
                Some(&long_name),
                NOW
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            send_one(
                &mut conn,
                &run2,
                "general",
                "claude",
                "team-b",
                "hi",
                Some("a\u{0007}b"),
                NOW
            ),
            Err(Error::Invalid)
        ));
        // Malformed ids.
        let (run3, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn, &run3, "general", "claude", "team b", "hi", None, NOW
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            send_one(
                &mut conn,
                &run3,
                "general",
                "claude",
                &"t".repeat(65),
                "hi",
                None,
                NOW
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            send_one(
                &mut conn, "", "general", "claude", "team-b", "hi", None, NOW
            ),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn pair_window_allows_10_in_10_minutes_then_rate_limited() {
        let mut conn = db();
        // Per-run limit is 2 total, so spread the 10 pair sends over 5 runs.
        let mut sent = 0;
        while sent < 10 {
            let (r, _) = trigger_run(&mut conn, "general", "claude", "text");
            for k in 0..2 {
                if sent >= 10 {
                    break;
                }
                send_one(
                    &mut conn,
                    &r,
                    "general",
                    "claude",
                    "team-b",
                    &format!("m{sent}{k}"),
                    None,
                    NOW,
                )
                .unwrap();
                sent += 1;
            }
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM cross_team_message WHERE source_team_id='home' AND target_team_id='team-b'"
            ),
            10
        );
        // 11th in the same 10-minute window -> RATE_LIMITED, nothing written.
        let (r11, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &r11,
                "general",
                "claude",
                "team-b",
                "blocked",
                None,
                NOW + 1000
            ),
            Err(Error::RateLimited)
        ));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM cross_team_message"), 10);
        // A different target team is unaffected by the pair limit (team window 10 < 20).
        send_one(
            &mut conn,
            &r11,
            "general",
            "claude",
            "team-c",
            "other team",
            None,
            NOW + 1000,
        )
        .unwrap();
        // After the window slides past 10 minutes, team-b is allowed again.
        let (r12, _) = trigger_run(&mut conn, "general", "claude", "text");
        send_one(
            &mut conn,
            &r12,
            "general",
            "claude",
            "team-b",
            "after window",
            None,
            NOW + WINDOW_MS + 1,
        )
        .unwrap();
    }

    #[test]
    fn team_window_allows_20_in_10_minutes_then_rate_limited() {
        let mut conn = db();
        conn.execute_batch(
            "INSERT INTO team(id,device_id,name) VALUES('team-e','desktop','Team E');
             INSERT INTO channel(id,team_id,name,kind) VALUES('channel-e','team-e','Team E','team');
             INSERT INTO membership(team_id,partner_id) VALUES('team-e','gemini');
             INSERT INTO team(id,device_id,name) VALUES('team-f','desktop','Team F');
             INSERT INTO channel(id,team_id,name,kind) VALUES('channel-f','team-f','Team F','team');",
        )
        .unwrap();
        let targets = ["team-b", "team-c", "team-d", "team-e", "team-f"];
        let mut total = 0;
        while total < 20 {
            let (r, _) = trigger_run(&mut conn, "general", "claude", "text");
            let target = targets[total / 4]; // 4 per pair (< pair limit 10), 20 across the team
            for _ in 0..2 {
                send_one(&mut conn, &r, "general", "claude", target, "x", None, NOW).unwrap();
                total += 1;
            }
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM cross_team_message WHERE source_team_id='home'"
            ),
            20
        );
        // 21st from home, to a pair that has only 4 -> still RATE_LIMITED by the team window.
        let (r21, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn,
                &r21,
                "general",
                "claude",
                "team-b",
                "blocked",
                None,
                NOW + 1
            ),
            Err(Error::RateLimited)
        ));
        // Another team (lab) is not affected by home's window.
        let (lab_run, _) = trigger_run(&mut conn, "lab", "codex", "text");
        send_one(
            &mut conn,
            &lab_run,
            "lab",
            "codex",
            "team-b",
            "hello",
            None,
            NOW + 1,
        )
        .unwrap();
    }

    #[test]
    fn per_run_limit_is_two_total_even_after_window() {
        let mut conn = db();
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        send_one(
            &mut conn, &run, "general", "claude", "team-b", "1", None, NOW,
        )
        .unwrap();
        send_one(
            &mut conn,
            &run,
            "general",
            "claude",
            "team-c",
            "2",
            None,
            NOW + 1,
        )
        .unwrap();
        // Third from the same run: even far outside the window and to another team.
        assert!(matches!(
            send_one(
                &mut conn,
                &run,
                "general",
                "claude",
                "team-d",
                "3",
                None,
                NOW + 2 * WINDOW_MS
            ),
            Err(Error::RateLimited)
        ));
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM cross_team_message WHERE source_run_id='{run}'")
            ),
            2
        );
    }

    #[test]
    fn hop_inherits_until_third_hop_is_loop_limit() {
        let mut conn = db();
        // hop 1: claude (home/general) -> team-b, wakes Gemini -> message M1, run R1.
        let (r0, _) = trigger_run(&mut conn, "general", "claude", "text");
        let h1 = send_one(
            &mut conn,
            &r0,
            "general",
            "claude",
            "team-b",
            "h1",
            Some("Gemini"),
            NOW,
        )
        .unwrap();
        assert_eq!(h1.hop, 1);
        let (m1, c1, r1): (String, String, String) = conn
            .query_row(
                "SELECT ct.message_id,ct.chain_id,r.id FROM cross_team_message ct
                 JOIN run r ON r.message_id=ct.message_id WHERE ct.hop=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(m1, c1);
        assert_eq!(dispatch::claim(&mut conn).unwrap().unwrap().run_id, r1);
        // hop 2: gemini sends from the woken run R1 in channel-b -> team-c, wakes DeepSeek.
        let h2 = send_one(
            &mut conn,
            &r1,
            "channel-b",
            "gemini",
            "team-c",
            "h2",
            Some("DeepSeek"),
            NOW + 1,
        )
        .unwrap();
        assert_eq!(h2.hop, 2);
        let (m2, c2, r2): (String, String, String) = conn
            .query_row(
                "SELECT ct.message_id,ct.chain_id,r.id FROM cross_team_message ct
                 JOIN run r ON r.message_id=ct.message_id WHERE ct.hop=2",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(c2, m1, "chain_id stays the root message id");
        assert_ne!(m2, r2, "run id is not the message id");
        let msgs_before = count(&conn, "SELECT COUNT(*) FROM message");
        assert_eq!(dispatch::claim(&mut conn).unwrap().unwrap().run_id, r2);
        // hop 3: deepseek replies from R2 -> LOOP_LIMIT, nothing written.
        assert!(matches!(
            send_one(
                &mut conn,
                &r2,
                "channel-c",
                "deepseek",
                "team-d",
                "h3",
                None,
                NOW + 2
            ),
            Err(Error::LoopLimit)
        ));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message"), msgs_before);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM cross_team_message WHERE hop>2"),
            0
        );
        assert_eq!(
            count(
                &conn,
                &format!("SELECT COUNT(*) FROM cross_team_message WHERE chain_id='{m1}'")
            ),
            2
        );
    }

    #[test]
    fn limits_are_read_from_persisted_rows() {
        // Pre-populate cross_team_message directly (as if the process had restarted and the
        // in-memory state were gone): the 11th pair send is still refused.
        let mut conn = db();
        for i in 0..10 {
            conn.execute(
                "INSERT INTO cross_team_message(message_id,source_run_id,source_channel_id,source_team_id,
                 source_team_name,source_partner_id,source_partner_name,target_team_id,target_channel_id,
                 chain_id,hop,created_at)
                 VALUES(?1,?2,'general','home','Tellurion','claude','Claude','team-b','channel-b',?1,1,?3)",
                params![format!("old-{i}"), format!("oldrun-{i}"), NOW - 1000],
            )
            .unwrap();
        }
        let (run, _) = trigger_run(&mut conn, "general", "claude", "text");
        assert!(matches!(
            send_one(
                &mut conn, &run, "general", "claude", "team-b", "blocked", None, NOW
            ),
            Err(Error::RateLimited)
        ));
    }
}
