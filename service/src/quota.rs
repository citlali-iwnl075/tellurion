use crate::{Error, Result, commands::Change, db, dispatch::now, wire::*};
use rusqlite::{Connection, params};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Report {
    Codex(Vec<Window>),
    Partner {
        #[serde(rename = "partnerId")]
        partner_id: String,
        #[serde(rename = "observedAt")]
        observed_at: i64,
        items: Vec<Window>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Window {
    limit_id: String,
    window_minutes: u32,
    used_percent: u32,
    resets_at: Option<i64>,
}

pub fn read(conn: &mut Connection) -> Result<QuotaPage> {
    let mut stmt = conn.prepare(
        "SELECT bucket,minutes,used,resets,observed,partner FROM temp.quota_window
         WHERE resets IS NULL OR resets > ? ORDER BY partner,bucket,minutes",
    )?;
    let items = stmt
        .query_map([now(conn)?], |r| {
            Ok(QuotaRow {
                partner_id: r.get(5)?,
                limit_id: r.get(0)?,
                window_minutes: r.get(1)?,
                used_percent: r.get(2)?,
                resets_at: r.get(3)?,
                observed_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(QuotaPage {
        items,
        seq: db::seq(conn)?,
    })
}

pub fn replace(conn: &mut Connection, report: Report) -> Result<i64> {
    let timestamp = now(conn)?;
    let (partner, observed, items) = match report {
        Report::Codex(items) => ("codex".to_owned(), timestamp, items),
        Report::Partner {
            partner_id,
            observed_at,
            items,
        } => {
            if !matches!(partner_id.as_str(), "claude" | "gemini")
                || !(1..=timestamp + 60_000).contains(&observed_at)
                || items
                    .iter()
                    .any(|x| x.limit_id != partner_id || !matches!(x.window_minutes, 300 | 10080))
            {
                return Err(Error::Invalid);
            }
            (partner_id, observed_at, items)
        }
    };
    if items.len() > 64 {
        return Err(Error::Invalid);
    }
    let tx = conn.transaction()?;
    let old = tx.execute("DELETE FROM temp.quota_window WHERE partner=?", [&partner])?;
    if old == 0 && items.is_empty() {
        return Ok(db::seq(&tx)?);
    }
    for item in items {
        let id = item.limit_id;
        if !(1..=96).contains(&id.len())
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
            || item.window_minutes == 0
            || item.used_percent > 100
            || item
                .resets_at
                .is_some_and(|r| !(1..=db::MAX_SAFE).contains(&r))
            || tx.execute(
                "INSERT OR IGNORE INTO temp.quota_window VALUES(?,?,?,?,?,?)",
                params![
                    partner,
                    id,
                    item.window_minutes,
                    item.used_percent,
                    item.resets_at,
                    observed
                ],
            )? != 1
        {
            return Err(Error::Invalid);
        }
    }
    let seq = Change::Quota(&partner).append(&tx, timestamp, None)?;
    tx.commit()?;
    Ok(seq)
}
