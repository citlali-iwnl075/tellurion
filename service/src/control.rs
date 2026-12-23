//! Desktop-only approval handoff. The runner keeps the exact action in memory.
use crate::{Error, Result, commands::Change, dispatch::now, http::DesktopIdentity, wire::*};
use rusqlite::{Connection, OptionalExtension, params};

fn validate(run: &str, call: &str, version: &str) -> Result<()> {
    if [run, call]
        .iter()
        .any(|s| uuid::Uuid::parse_str(s).is_err())
        || version.len() != 64
        || !version.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

pub fn propose(
    db: &mut Connection,
    p: ControlProposal,
    device: DesktopIdentity,
) -> Result<ControlTicket> {
    validate(&p.run_id, &p.call_id, &p.resource_version)?;
    if p.summary.trim().is_empty()
        || p.summary.len() > 512
        || p.summary.chars().any(char::is_control)
    {
        return Err(Error::Invalid);
    }
    let op = serde_json::to_value(&p.operation).map_err(|_| Error::Invalid)?;
    let tx = db.transaction()?;
    let at = now(&tx)?;
    if p.expires_at <= at || p.expires_at > at + 45_000 {
        return Err(Error::Invalid);
    }
    let channel: String = tx
        .query_row(
            "SELECT m.channel_id FROM run r JOIN message m ON r.message_id=m.id
         WHERE r.id=? AND r.device_id=? AND r.status='running'",
            params![p.run_id, device.id()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    // Never let a lost response or a retried model tool call create another card.
    if tx.execute(
        "INSERT INTO tool_call(id,run_id,operation,status) VALUES(?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
        params![p.call_id,p.run_id,op.as_str().ok_or(Error::Invalid)?])? != 1 {
        return Err(Error::Revision);
    }
    if tx.execute(
        "INSERT INTO approval(id,call_id,device_id,summary,resource_version,expires_at)
                   VALUES(?1,?1,?5,?2,?3,?4) ON CONFLICT(id) DO NOTHING",
        params![
            p.call_id,
            p.summary,
            p.resource_version,
            p.expires_at,
            device.id()
        ],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Change::Collaboration(&channel, &p.call_id).append_from(&tx, at, None, device.id())?;
    tx.commit()?;
    Ok(ControlTicket {
        run_id: p.run_id,
        call_id: p.call_id,
        resource_version: p.resource_version,
        expires_at: p.expires_at,
        state: ControlState::Pending,
    })
}

pub fn claim(
    db: &mut Connection,
    q: ControlClaim,
    device: DesktopIdentity,
) -> Result<ControlTicket> {
    validate(&q.run_id, &q.call_id, &q.resource_version)?;
    let tx = db.transaction()?;
    let at = now(&tx)?;
    // No success replay. An ambiguous transport failure must never repeat input.
    let expires_at = tx
        .query_row(
            "UPDATE tool_call SET status='claimed'
         WHERE id=?1 AND run_id=?2 AND status='approved' AND operation GLOB 'desktop_*'
           AND EXISTS(SELECT 1 FROM approval a JOIN decision d ON d.approval_id=a.id
             JOIN run r ON r.id=?2
             WHERE a.id=?1 AND a.call_id=?1 AND a.resource_version=?3 AND a.expires_at>?4
               AND d.allowed=1 AND d.device_id=a.device_id AND a.device_id=?5
               AND r.device_id=a.device_id AND r.status='running')
         RETURNING (SELECT expires_at FROM approval WHERE id=?1)",
            params![q.call_id, q.run_id, q.resource_version, at, device.id()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    tx.commit()?;
    Ok(ControlTicket {
        run_id: q.run_id,
        call_id: q.call_id,
        resource_version: q.resource_version,
        expires_at,
        state: ControlState::Claimed,
    })
}

pub fn cancel(
    db: &mut Connection,
    q: ControlClaim,
    device: DesktopIdentity,
) -> Result<ControlTicket> {
    validate(&q.run_id, &q.call_id, &q.resource_version)?;
    let tx = db.transaction()?;
    let (channel, expires_at): (String, i64) = tx
        .query_row(
            "SELECT m.channel_id,a.expires_at FROM approval a JOIN tool_call t ON t.id=a.call_id
         JOIN run r ON r.id=t.run_id JOIN message m ON m.id=r.message_id
         WHERE a.id=?1 AND t.id=?1 AND t.run_id=?2 AND a.resource_version=?3
           AND a.device_id=?4 AND r.device_id=a.device_id AND t.operation GLOB 'desktop_*'",
            params![q.call_id, q.run_id, q.resource_version, device.id()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    if tx.execute(
        "UPDATE tool_call SET status='cancelled' WHERE id=? AND status IN ('pending','approved')",
        [&q.call_id],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Change::Collaboration(&channel, &q.call_id).append_from(&tx, now(&tx)?, None, device.id())?;
    tx.commit()?;
    Ok(ControlTicket {
        run_id: q.run_id,
        call_id: q.call_id,
        resource_version: q.resource_version,
        expires_at,
        state: ControlState::Cancelled,
    })
}
