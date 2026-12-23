//! S147: generic CLI approval handoff (file edit / command / other).
//!
//! Desktop control keeps its own routes in `control.rs` (operation GLOB
//! `desktop_*`, 45 s expiry, 512 B summary). These generic routes create plain
//! `tool_call` rows with a kind string (`file_edit` / `command` / `other`), a
//! 10-minute expiry and a 4 KiB Markdown summary; the collaboration panel
//! already renders cards whose `operation` is not a known `ControlOperation`
//! by showing `summary` as Markdown.
use crate::{Error, Result, commands::Change, dispatch::now, http::DesktopIdentity, wire::*};
use rusqlite::{Connection, OptionalExtension, params};

pub const MAX_SUMMARY_BYTES: usize = 4096;
pub const MAX_TTL_MS: i64 = 10 * 60 * 1000;

pub fn allowed_kind(kind: &str) -> bool {
    matches!(kind, "file_edit" | "command" | "other")
}

/// Markdown-friendly summary: non-blank, at most 4 KiB, no control characters
/// except LF and TAB.
pub fn valid_summary(summary: &str) -> bool {
    !summary.trim().is_empty()
        && summary.len() <= MAX_SUMMARY_BYTES
        && !summary
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
}

pub fn valid_expiry(expires_at: i64, now: i64) -> bool {
    expires_at > now && expires_at <= now + MAX_TTL_MS
}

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
    p: ApprovalProposal,
    device: DesktopIdentity,
) -> Result<ControlTicket> {
    validate(&p.run_id, &p.call_id, &p.resource_version)?;
    if !allowed_kind(&p.operation) || !valid_summary(&p.summary) {
        return Err(Error::Invalid);
    }
    let tx = db.transaction()?;
    let at = now(&tx)?;
    if !valid_expiry(p.expires_at, at) {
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
    // A retried propose with the same callId must not create a second card.
    if tx.execute(
        "INSERT INTO tool_call(id,run_id,operation,status) VALUES(?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
        params![p.call_id, p.run_id, p.operation],
    )? != 1
    {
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

/// Cancel one pending (or approved) CLI approval card. `id` is the callId in
/// the path; the body carries `{run_id, resource_version}` (Decide style).
pub fn cancel(
    db: &mut Connection,
    id: &str,
    q: ApprovalCancel,
    device: DesktopIdentity,
) -> Result<ControlTicket> {
    validate(&q.run_id, id, &q.resource_version)?;
    let tx = db.transaction()?;
    let (channel, expires_at): (String, i64) = tx
        .query_row(
            "SELECT m.channel_id,a.expires_at FROM approval a JOIN tool_call t ON t.id=a.call_id
         JOIN run r ON r.id=t.run_id JOIN message m ON m.id=r.message_id
         WHERE a.id=?1 AND t.id=?1 AND t.run_id=?2 AND a.resource_version=?3
           AND a.device_id=?4 AND r.device_id=a.device_id AND t.operation NOT GLOB 'desktop_*'",
            params![id, q.run_id, q.resource_version, device.id()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    if tx.execute(
        "UPDATE tool_call SET status='cancelled' WHERE id=? AND status IN ('pending','approved')",
        [id],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Change::Collaboration(&channel, id).append_from(&tx, now(&tx)?, None, device.id())?;
    tx.commit()?;
    Ok(ControlTicket {
        run_id: q.run_id,
        call_id: id.to_owned(),
        resource_version: q.resource_version,
        expires_at,
        state: ControlState::Cancelled,
    })
}

/// Store an authorisation, not a promise that the CLI finished execution.
/// The live grant is never stored or reconstructed from this history.
pub fn record_command(db: &mut Connection, p: RecordCommand, device: DesktopIdentity) -> Result<bool> {
    if !valid_summary(&p.command) || p.command.contains(['\n', '\t']) {
        return Err(Error::Invalid);
    }
    let tx = db.transaction()?;
    let at = now(&tx)?;
    let n = tx.execute(
        "INSERT INTO command_record(run_id,command,allowed_at)
         SELECT r.id,?1,?2 FROM run r JOIN message m ON r.message_id=m.id
         WHERE r.id=?3 AND r.device_id=?4 AND r.status='running'
           AND r.partner_id=?5 AND m.channel_id=?6",
        params![p.command, at, p.run_id, device.id(), p.partner_id, p.channel_id],
    )?;
    if n != 1 {
        return Err(Error::Revision);
    }
    tx.commit()?;
    Ok(true)
}

pub fn command_records(db: &Connection, channel: &str, device: DesktopIdentity) -> Result<Vec<CommandRecord>> {
    let mut stmt = db.prepare(
        "SELECT a.run_id,r.partner_id,a.command,a.allowed_at FROM command_record a
         JOIN run r ON r.id=a.run_id JOIN message m ON m.id=r.message_id
         JOIN channel c ON c.id=m.channel_id JOIN channel target ON target.id=?1
         WHERE r.device_id=?2 AND (c.id=target.id OR (target.kind='team' AND c.team_id=target.team_id))
         ORDER BY a.id DESC LIMIT 100",
    )?;
    let records = stmt.query_map(params![channel, device.id()], |r| {
        Ok(CommandRecord {
            run_id: r.get(0)?,
            partner_id: r.get(1)?,
            command: r.get(2)?,
            allowed_at: r.get(3)?,
        })
    })?.collect::<rusqlite::Result<_>>()?;
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_rules() {
        assert!(valid_summary("修改 `D:/Work/team/a.md`"));
        assert!(valid_summary("第一行\n第二行\n\t缩进"));
        assert!(valid_summary(&"a".repeat(MAX_SUMMARY_BYTES)));
        assert!(!valid_summary(""));
        assert!(!valid_summary("  \n\t "));
        assert!(!valid_summary(&"a".repeat(MAX_SUMMARY_BYTES + 1)));
        // Multibyte cut at the byte limit (4096 is not a multiple of 3).
        assert!(!valid_summary(&"中".repeat(1366)));
        assert!(!valid_summary("a\rb"));
        assert!(!valid_summary("a\u{0007}b"));
    }

    #[test]
    fn kind_rules() {
        for ok in ["file_edit", "command", "other"] {
            assert!(allowed_kind(ok), "rejected {ok}");
        }
        for bad in [
            "",
            "desktop_patch",
            "shell",
            "file_edit ",
            "FILE_EDIT",
            "bypass",
        ] {
            assert!(!allowed_kind(bad), "accepted {bad}");
        }
    }

    #[test]
    fn expiry_rules() {
        let now = 1_000_000;
        assert!(valid_expiry(now + 1, now));
        assert!(valid_expiry(now + MAX_TTL_MS, now));
        assert!(!valid_expiry(now, now));
        assert!(!valid_expiry(now - 1, now));
        assert!(!valid_expiry(now + MAX_TTL_MS + 1, now));
    }
}
