//! S402: daily-limit holds pushed by the desktop main process.
//!
//! The desktop main process sums each partner's daily usage against its own limit and sends
//! the complete hold list for the partners that reached today's limit:
//! `POST /v1/internal/partner-daily-holds { holds: [{ partnerId, until }] }`, where `until`
//! is UTC ms (the desktop's next local midnight). Every request replaces the previous list
//! wholesale; an empty list releases everybody. Holds live in the connection-local temp
//! table `temp.partner_daily_hold` (same class as `temp.quota_window`): nothing is persisted,
//! a restarted service starts empty, and the app re-sends on reconnect.
//!
//! A hold stops holding by query alone (`until > now`) — there is no timer. Held partners
//! are skipped only by automatic partner selection:
//! - `peer_dispatch` `Target::Auto` pick,
//! - `goal_flow` auto-assign and rework after a rejected review,
//! - `duty` automatic reassign target.
//! Messages the user sends, named / to-all dispatch, queued work and running work are never
//! blocked (see `dispatch.rs` claim SQL, which is untouched).

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;

use crate::db;
use crate::{Error, Result};

/// The longest `until` a client may ask for: 26 hours from `now`. The desktop sends the next
/// local midnight (at most 24 h away); the extra 2 h absorb clock / timezone differences
/// between the desktop and the service.
pub(crate) const MAX_UNTIL_AHEAD_MS: i64 = 26 * 60 * 60 * 1000;

/// Request body of `POST /v1/internal/partner-daily-holds`.
/// Unknown fields (top-level or per entry) are rejected by serde, so a malformed body never
/// reaches `replace`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    holds: Vec<Item>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    partner_id: String,
    until: i64,
}

/// S402: true while `partner_id` has a hold whose `until` is still in the future.
/// `until <= now` releases the partner by the query condition alone — no timer.
///
/// The temp table is created by `Db::open` on live connections. Older test fixtures that
/// build their own schema without it read as "not held" (same fallback style as
/// `goal_flow::quota_or_default`).
pub(crate) fn is_held_tx(tx: &Connection, partner_id: &str, now: i64) -> Result<bool> {
    match tx
        .query_row(
            "SELECT 1 FROM temp.partner_daily_hold WHERE partner_id=?1 AND until > ?2",
            params![partner_id, now],
            |_| Ok(()),
        )
        .optional()
    {
        Ok(found) => Ok(found.is_some()),
        Err(_) => Ok(false),
    }
}

fn known_partner_tx(tx: &Connection, partner_id: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM partner WHERE id=?1)",
        [partner_id],
        |r| r.get::<_, bool>(0),
    )?)
}

/// S402: validates the complete list against `now`, then replaces the temp hold list.
///
/// The whole batch is rejected with `Error::Invalid` (→ HTTP 400 `INVALID`) and the old list
/// is left untouched when any entry:
/// - names a partner that is not in the `partner` table ("unknown"),
/// - repeats a partnerId,
/// - has an `until` that is not a safe integer, is earlier than `now`, or is more than
///   26 hours after `now`.
///
/// Returns the number of holds stored.
pub fn replace(db: &mut Connection, req: Request) -> Result<usize> {
    let now = crate::dispatch::now(db)?;
    replace_at(db, req, now)
}

/// `replace` with an explicit `now` (tests use a fixed clock).
pub(crate) fn replace_at(db: &mut Connection, req: Request, now: i64) -> Result<usize> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(req.holds.len());
    for item in &req.holds {
        if item.until < 0 || item.until > db::MAX_SAFE {
            return Err(Error::Invalid);
        }
        if item.until < now || item.until - now > MAX_UNTIL_AHEAD_MS {
            return Err(Error::Invalid);
        }
        if !seen.insert(item.partner_id.as_str()) {
            return Err(Error::Invalid);
        }
        if !known_partner_tx(db, &item.partner_id)? {
            return Err(Error::Invalid);
        }
    }
    let tx = db.transaction()?;
    tx.execute("DELETE FROM temp.partner_daily_hold", [])?;
    {
        let mut insert =
            tx.prepare("INSERT INTO temp.partner_daily_hold(partner_id, until) VALUES(?1, ?2)")?;
        for item in &req.holds {
            insert.execute(params![item.partner_id, item.until])?;
        }
    }
    let count = req.holds.len();
    tx.commit()?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;
    const HOUR: i64 = 3_600_000;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(include_str!("../migrations/demo.sql")).unwrap();
        crate::db::create_temp_tables(&conn).unwrap();
        conn
    }

    fn req(holds: &[(&str, i64)]) -> Request {
        Request {
            holds: holds
                .iter()
                .map(|(id, until)| Item { partner_id: (*id).to_owned(), until: *until })
                .collect(),
        }
    }

    fn rows(conn: &Connection) -> Vec<(String, i64)> {
        let mut stmt = conn
            .prepare("SELECT partner_id, until FROM temp.partner_daily_hold ORDER BY partner_id")
            .unwrap();
        let mapped = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .unwrap();
        mapped.map(|r| r.unwrap()).collect()
    }

    #[test]
    fn replace_stores_the_complete_list_and_a_later_request_replaces_it_wholesale() {
        let mut conn = db();
        let n = replace_at(
            &mut conn,
            req(&[("claude", NOW + HOUR), ("codex", NOW + 2 * HOUR)]),
            NOW,
        )
        .unwrap();
        assert_eq!(n, 2);
        assert_eq!(
            rows(&conn),
            vec![
                ("claude".to_owned(), NOW + HOUR),
                ("codex".to_owned(), NOW + 2 * HOUR)
            ]
        );
        assert!(is_held_tx(&conn, "claude", NOW).unwrap());
        assert!(is_held_tx(&conn, "codex", NOW).unwrap());
        assert!(!is_held_tx(&conn, "gemini", NOW).unwrap());

        // 整份替换：新名单只有 codex → claude 放行。
        let n = replace_at(&mut conn, req(&[("codex", NOW + 3 * HOUR)]), NOW).unwrap();
        assert_eq!(n, 1);
        assert_eq!(rows(&conn), vec![("codex".to_owned(), NOW + 3 * HOUR)]);
        assert!(!is_held_tx(&conn, "claude", NOW).unwrap());
        assert!(is_held_tx(&conn, "codex", NOW).unwrap());
    }

    #[test]
    fn empty_list_releases_everyone() {
        let mut conn = db();
        replace_at(
            &mut conn,
            req(&[("claude", NOW + HOUR), ("codex", NOW + HOUR)]),
            NOW,
        )
        .unwrap();
        let n = replace_at(&mut conn, req(&[]), NOW).unwrap();
        assert_eq!(n, 0);
        assert!(rows(&conn).is_empty());
        assert!(!is_held_tx(&conn, "claude", NOW).unwrap());
        assert!(!is_held_tx(&conn, "codex", NOW).unwrap());
    }

    #[test]
    fn hold_expires_by_query_at_until_without_any_timer() {
        let mut conn = db();
        replace_at(&mut conn, req(&[("claude", NOW + HOUR)]), NOW).unwrap();
        assert!(is_held_tx(&conn, "claude", NOW).unwrap());
        assert!(is_held_tx(&conn, "claude", NOW + HOUR - 1).unwrap());
        // until 到点就算放行：查询条件是 `until > now`。
        assert!(!is_held_tx(&conn, "claude", NOW + HOUR).unwrap());
        assert!(!is_held_tx(&conn, "claude", NOW + HOUR + 1).unwrap());
        // 到点后的行还在表里（不靠删除/定时器），只是查询条件不放它进来。
        assert_eq!(rows(&conn).len(), 1);
    }

    #[test]
    fn bad_batches_are_rejected_whole_and_leave_the_old_list_untouched() {
        let mut conn = db();
        replace_at(&mut conn, req(&[("claude", NOW + HOUR)]), NOW).unwrap();
        let old = rows(&conn);
        let cases: Vec<(&str, Request)> = vec![
            ("unknown partner", req(&[("nobody", NOW + HOUR)])),
            (
                "unknown partner mixed with a valid one",
                req(&[("codex", NOW + HOUR), ("nobody", NOW + HOUR)]),
            ),
            (
                "duplicate partnerId",
                req(&[("codex", NOW + HOUR), ("codex", NOW + 2 * HOUR)]),
            ),
            ("until earlier than now", req(&[("codex", NOW - 1)])),
            (
                "until more than 26 hours ahead",
                req(&[("codex", NOW + MAX_UNTIL_AHEAD_MS + 1)]),
            ),
            (
                "until not a safe integer",
                req(&[("codex", db::MAX_SAFE + 1)]),
            ),
            ("negative until", req(&[("codex", -1)])),
            ("i64::MAX until", req(&[("codex", i64::MAX)])),
        ];
        for (name, body) in cases {
            let result = replace_at(&mut conn, body, NOW);
            assert!(
                matches!(result, Err(Error::Invalid)),
                "{name}: expected INVALID"
            );
            assert_eq!(rows(&conn), old, "{name}: old list must stay untouched");
            assert!(
                is_held_tx(&conn, "claude", NOW).unwrap(),
                "{name}: old hold must stay"
            );
            assert!(
                !is_held_tx(&conn, "codex", NOW).unwrap(),
                "{name}: rejected partner must not be held"
            );
        }
    }

    #[test]
    fn boundaries_until_now_and_exactly_26_hours_are_accepted() {
        let mut conn = db();
        // 等于 now 不算「早于现在」：整批接受，但查询条件立刻判过期。
        assert_eq!(
            replace_at(&mut conn, req(&[("claude", NOW)]), NOW).unwrap(),
            1
        );
        assert!(!is_held_tx(&conn, "claude", NOW).unwrap());
        assert_eq!(
            replace_at(
                &mut conn,
                req(&[("claude", NOW + MAX_UNTIL_AHEAD_MS)]),
                NOW
            )
            .unwrap(),
            1
        );
        assert!(is_held_tx(&conn, "claude", NOW).unwrap());
    }

    #[test]
    fn serde_rejects_extra_or_mistyped_fields() {
        let parse = |s: &str| serde_json::from_str::<Request>(s);
        assert!(parse(r#"{"holds":[]}"#).is_ok());
        assert!(
            parse(r#"{"holds":[{"partnerId":"claude","until":1800000000000}]}"#).is_ok()
        );
        // 多出来的栏位（顶层 / 每笔）都拒绝。
        assert!(parse(r#"{"holds":[],"extra":1}"#).is_err());
        assert!(
            parse(r#"{"holds":[{"partnerId":"claude","until":1800000000000,"extra":1}]}"#)
                .is_err()
        );
        // 缺栏位 / 型别不对。
        assert!(parse(r#"{"holds":[{"partnerId":"claude"}]}"#).is_err());
        assert!(parse(r#"{"holds":[{"partnerId":"claude","until":1.5}]}"#).is_err());
        assert!(
            parse(r#"{"holds":[{"partnerId":"claude","until":"1800000000000"}]}"#).is_err()
        );
        assert!(parse(r#"{"holds":[{"id":"claude","until":1}]}"#).is_err());
        assert!(parse(r#"{"items":[]}"#).is_err());
        assert_eq!(MAX_UNTIL_AHEAD_MS, 26 * 60 * 60 * 1000);
    }

    #[test]
    fn missing_temp_table_reads_as_not_held() {
        // 旧测试夹具没有建 temp.partner_daily_hold 也不会爆。
        let conn = Connection::open_in_memory().unwrap();
        assert!(!is_held_tx(&conn, "claude", NOW).unwrap());
    }
}
