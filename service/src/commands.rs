use crate::{Error, Result, db::*, wire::*};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

#[derive(serde::Serialize)]
pub enum Command {
    Send(String, SendMessage),
    Draft(String, SaveDraft),
    Override(String, String, SetOverride),
    StartSummary(String, StartSummary),
    MarkSummaryRead(String, String, MarkSummaryRead),
    ResponderReply(String, ResponderReply),
}

impl Db {
    pub async fn write(&self, cmd: Command) -> Result<Event> {
        let root = self.attachments().to_path_buf();
        self.mutate(move |db| execute_in(db, cmd, Some(&root)))
            .await
    }
}

#[cfg(test)]
fn execute(db: &mut Connection, cmd: Command) -> Result<Event> {
    execute_in(db, cmd, None)
}

fn execute_in(db: &mut Connection, cmd: Command, blobs: Option<&std::path::Path>) -> Result<Event> {
    let key = match &cmd {
        Command::Send(_, input) => &input.request_id,
        Command::Draft(_, input) => &input.request_id,
        Command::Override(_, _, input) => &input.request_id,
        Command::StartSummary(_, input) => &input.request_id,
        Command::MarkSummaryRead(_, _, input) => &input.request_id,
        Command::ResponderReply(_, input) => &input.request_id,
    };
    let digest = crate::teams::fingerprint(key, &cmd)?;
    let tx = db.transaction()?;
    if let Some(seq) = crate::teams::previous(&tx, key, &digest)? {
        return events(&tx, seq - 1, 1)?.items.pop().ok_or(Error::Storage);
    }
    let request = Some((key.as_str(), &digest[..]));
    let now = crate::dispatch::now(&tx)?;
    let seq = match &cmd {
        Command::Send(channel, input) => send_tx(&tx, channel, input, now, request, blobs)?,
        Command::Draft(channel, input) => {
            if input.text.len() > MAX_TEXT {
                return Err(Error::Invalid);
            }
            let rev = draft(&tx, channel)?.revision;
            if input.expected_revision != rev {
                return Err(Error::Revision);
            }
            tx.execute(
                "INSERT INTO draft(channel_id,device_id,text,revision) VALUES(?,'desktop',?,?)
                ON CONFLICT(channel_id) DO UPDATE SET text=excluded.text, revision=excluded.revision,
                device_id=excluded.device_id",
                params![channel,input.text,rev+1],
            )?;
            Change::Draft(channel, rev + 1).append(&tx, now, request)?
        }
        Command::Override(team, partner, input) => {
            if [&input.model, &input.effort]
                .into_iter()
                .flatten()
                .any(|s| s.trim().is_empty() || s.len() > 256 || s.contains(char::is_control))
            {
                return Err(Error::Invalid);
            }
            let rev = team_override(&tx, team, partner)?.revision;
            if input.expected_revision != rev {
                return Err(Error::Revision);
            }
            tx.execute(
                "INSERT INTO team_override(team_id,partner_id,model,effort,revision,device_id)
                VALUES(?,?,?,?,?,'desktop') ON CONFLICT(team_id,partner_id) DO UPDATE SET
                model=excluded.model,effort=excluded.effort,revision=excluded.revision,
                device_id=excluded.device_id",
                params![team, partner, input.model, input.effort, rev + 1],
            )?;
            Change::Override(team, partner, rev + 1).append(&tx, now, request)?
        }
        Command::StartSummary(channel, input) => {
            start_summary_tx(&tx, channel, input, now, request)?
        }
        Command::MarkSummaryRead(channel, round, input) => {
            mark_summary_read_tx(&tx, channel, round, input, now, request)?
        }
        Command::ResponderReply(channel, input) => {
            responder_reply_tx(&tx, channel, input, now, request)?
        }
    };
    let event = events(&tx, seq - 1, 1)?.items.pop().ok_or(Error::Storage)?;
    tx.commit()?;
    Ok(event)
}

pub fn send_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    input: &SendMessage,
    now: i64,
    request: Option<(&str, &[u8])>,
    blobs: Option<&std::path::Path>,
) -> Result<i64> {
    send_tx_from(tx, channel, input, now, request, blobs, "desktop")
}

pub(crate) fn send_tx_from(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    input: &SendMessage,
    now: i64,
    request: Option<(&str, &[u8])>,
    blobs: Option<&std::path::Path>,
    device: &str,
) -> Result<i64> {
    let key = &input.request_id;
    let attachments: &[String] = input.attachments.as_deref().unwrap_or(&[]);
    // Text may be empty only when there are attachments. A quote alone never counts as content.
    if (input.text.trim().is_empty() && attachments.is_empty())
        || input.text.len() > MAX_TEXT
        || input
            .draft_revision
            .is_some_and(|n| !(0..=MAX_SAFE).contains(&n))
    {
        return Err(Error::Invalid);
    }
    require_live_channel(tx, channel)?;
    // Quote replies: the quoted message must exist in the same channel (forgotten messages
    // still exist as rows, so they can be quoted). Blank ids mean "no quote".
    let reply_to = input
        .reply_to_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let excerpt = reply_to.and(input.reply_excerpt.as_deref()).and_then(|text| {
        let clean: String = text.chars().filter(|c| !c.is_control()).collect();
        let excerpt: String = clean.trim().chars().take(200).collect();
        let excerpt = excerpt.trim_end();
        (!excerpt.is_empty()).then(|| excerpt.to_owned())
    });
    if let Some(target) = reply_to {
        let found: Option<String> = tx
            .query_row("SELECT channel_id FROM message WHERE id=?", [target], |r| {
                r.get(0)
            })
            .optional()?;
        if found.as_deref() != Some(channel) {
            return Err(Error::Invalid);
        }
    }
    crate::partners::check_dispatch(tx, channel, input.recipient_ids.as_deref())?;
    // Attachments: at most 5, each id exists, its blob was uploaded, it is not bound to another
    // message yet, and the page stays within 50 MiB in total.
    if attachments.len() > crate::storage::MAX_ATTACHMENTS {
        return Err(Error::Invalid);
    }
    let mut bound: Vec<String> = Vec::with_capacity(attachments.len());
    let mut total_bytes: i64 = 0;
    for raw in attachments {
        let att_id = raw.trim();
        if att_id.is_empty() || bound.iter().any(|b| b == att_id) {
            return Err(Error::Invalid);
        }
        let row: Option<(String, i64)> = tx
            .query_row(
                "SELECT sha256, bytes FROM attachment WHERE id=?",
                [att_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((sha, bytes)) = row else {
            return Err(Error::Invalid);
        };
        let taken: Option<String> = tx
            .query_row(
                "SELECT message_id FROM message_attachment WHERE attachment_id=?",
                [att_id],
                |r| r.get(0),
            )
            .optional()?;
        if taken.is_some() {
            return Err(Error::Invalid);
        }
        let root = blobs.ok_or(Error::Invalid)?;
        if !crate::storage::blob_ready(root, &sha, bytes)? {
            return Err(Error::Invalid);
        }
        total_bytes = total_bytes.checked_add(bytes).ok_or(Error::Invalid)?;
        let limit = if device.starts_with("device-") && attachments.len() == 1 {
            crate::storage::MAX_PHONE_BYTES
        } else {
            crate::storage::MAX_TOTAL_BYTES
        };
        if total_bytes > limit as i64 {
            return Err(Error::Invalid);
        }
        bound.push(att_id.to_string());
    }
    let id = Uuid::new_v4().to_string();
    let seq = Change::Message(channel, &id).append_from(tx, now, request, device)?;
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,
                avatar,device_id,text,created_at,reply_to,reply_excerpt)
                SELECT ?1,c.id,c.channel_seq,?2,p.id,p.name,p.avatar,?7,?3,?4,?6,?8
                FROM channel c,profile p WHERE c.id=?5 AND p.id='owner'",
        params![id, key, input.text, now, channel, reply_to, device, excerpt],
    )?;
    for (position, att_id) in bound.iter().enumerate() {
        tx.execute(
            "INSERT INTO message_attachment(message_id,attachment_id,position) VALUES(?,?,?)",
            params![id, att_id, position as i64],
        )?;
    }
    // 1b 4.2: a mid-turn note was already written into the running partner's stdin,
    // so store it as history (and emit MessageCreated) without queueing new runs.
    if input.note != Some(true) {
        crate::activity::route(tx, channel, &id, input.recipient_ids.as_deref(), now)?;
        // S223: every user message in a team channel opens a new dispatch chain (rounds = runs).
        let _ = crate::peer_dispatch::open_chain_for_message_tx(tx, channel, &id, now)?;
    }
    let already_sent = if input.note == Some(true) {
        input.recipient_ids.as_ref()
    } else {
        input.injected_ids.as_ref()
    };
    if let Some(targets) = already_sent {
        // Delivery already happened via stdin. Keep the column association without
        // starting a second run or opening a peer dispatch chain.
        if input.injected_ids.is_some() {
            let Some(queued) = input.recipient_ids.as_ref() else {
                return Err(Error::Invalid);
            };
            if input.note == Some(true) || queued.len() + targets.len() > 64
                || queued.iter().any(|id| targets.contains(id))
            {
                return Err(Error::Invalid);
            }
            crate::partners::check_dispatch(tx, channel, Some(targets))?;
        }
        if targets.len() > 64 {
            return Err(Error::Invalid);
        }
        for (index, partner) in targets.iter().enumerate() {
            if targets[..index].contains(partner) {
                return Err(Error::Invalid);
            }
            crate::activity::record_recipient(tx, channel, &id, partner)?;
        }
    }
    // Never clear a newer draft, even if the parent retries after losing its HTTP response.
    if let Some(rev) = input.draft_revision
        && tx.execute(
            "UPDATE draft SET text='',revision=revision+1,device_id='desktop'
                    WHERE channel_id=? AND revision=? AND text=?",
            params![channel, rev, input.text],
        )? == 1
    {
        Change::Draft(channel, rev + 1).append(tx, now, None)?;
    }
    Ok(seq)
}

/// Picks the team-nickname-first display name for a partner (falls back to its real name).
pub(crate) fn team_partner_name(tx: &Connection, team: &str, partner: &str) -> Result<String> {
    let name: Option<String> = tx
        .query_row(
            "SELECT COALESCE(NULLIF(TRIM(m.nickname),''), NULLIF(TRIM(p.name),''), p.id)
             FROM partner p LEFT JOIN membership m ON m.team_id=? AND m.partner_id=p.id
             WHERE p.id=?",
            params![team, partner],
            |r| r.get(0),
        )
        .optional()?;
    let Some(name) = name else {
        return Err(Error::Invalid);
    };
    Ok(name.replace(char::is_control, " "))
}

/// `POST /v1/channels/{channel}/summaries`: enqueue a summary job for one partner.
/// Team channels only. The trigger message is a plain `summary_request` line, addressed only
/// to the chosen partner; the prompt itself is assembled later at claim time.
pub fn start_summary_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    input: &StartSummary,
    now: i64,
    request: Option<(&str, &[u8])>,
) -> Result<i64> {
    let key = &input.request_id;
    if input.partner_id.is_empty()
        || input.partner_id.len() > 256
        || input.partner_id.contains(char::is_control)
    {
        return Err(Error::Invalid);
    }
    let channel_row: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT team_id,kind,channel_seq FROM live_channel WHERE id=?",
            [channel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((team, kind, channel_seq)) = channel_row else {
        return Err(Error::Missing);
    };
    if kind != "team" {
        return Err(Error::Invalid);
    }
    let member: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM active_member WHERE team_id=? AND partner_id=?)",
        params![team, input.partner_id],
        |r| r.get(0),
    )?;
    if !member {
        return Err(Error::Invalid);
    }
    let redo = input.redo.unwrap_or(false);
    let (round_id, version, range_start_seq, range_end_seq) =
        summary_scope(tx, channel, redo, channel_seq)?;
    let name = team_partner_name(tx, &team, &input.partner_id)?;
    let text = if redo {
        format!("请{name}重新总结上一份")
    } else {
        format!("请{name}总结这一轮讨论")
    };
    let id = Uuid::new_v4().to_string();
    Change::Message(channel, &id).append(tx, now, None)?;
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,
                avatar,device_id,text,created_at,reply_to,kind)
                SELECT ?1,c.id,c.channel_seq,?2,p.id,p.name,p.avatar,'desktop',?3,?4,NULL,'summary_request'
                FROM channel c,profile p WHERE c.id=?5 AND p.id='owner'",
        params![id, key, text, now, channel],
    )?;
    crate::activity::route(
        tx,
        channel,
        &id,
        Some(std::slice::from_ref(&input.partner_id)),
        now,
    )?;
    let run_id: String = tx.query_row(
        "SELECT id FROM run WHERE message_id=? AND partner_id=? ORDER BY rowid DESC LIMIT 1",
        params![id, input.partner_id],
        |r| r.get(0),
    )?;
    tx.execute("UPDATE run SET kind='summary' WHERE id=?", [&run_id])?;
    tx.execute(
        "INSERT INTO summary_job(run_id,channel_id,round_id,version,author_partner_id,
                range_start_seq,range_end_seq,created_at,outcome)
                VALUES(?,?,?,?,?,?,?,?,'')",
        params![
            run_id,
            channel,
            round_id,
            version,
            input.partner_id,
            range_start_seq,
            range_end_seq,
            now
        ],
    )?;
    let seq = Change::Collaboration(channel, &round_id).append(tx, now, request)?;
    Ok(seq)
}

/// `POST /v1/channels/{channel}/summaries/{round}/read`: mark every unread version of the
/// latest summary of that round as read. Already-read rounds stay untouched (idempotent).
pub fn mark_summary_read_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    round: &str,
    _input: &MarkSummaryRead,
    now: i64,
    request: Option<(&str, &[u8])>,
) -> Result<i64> {
    let target_rowid: Option<i64> = tx
        .query_row(
            "SELECT rowid FROM round_summary WHERE channel_id=? AND round_id=? AND message_id IS NOT NULL
             ORDER BY version DESC, rowid DESC LIMIT 1",
            params![channel, round],
            |r| r.get(0),
        )
        .optional()?;
    let Some(target_rowid) = target_rowid else {
        return Err(Error::Missing);
    };
    // 看过了：这份（最新版本）和更早的未读一起收起；已读的保留原 read_at。
    tx.execute(
        "UPDATE round_summary SET read_at=?
         WHERE channel_id=? AND read_at IS NULL AND message_id IS NOT NULL AND rowid <= ?",
        params![now, channel, target_rowid],
    )?;
    let seq = Change::Collaboration(channel, round).append(tx, now, request)?;
    Ok(seq)
}

/// Phone summaries arrive individually. Never mark an earlier, hidden or unseen round read.
pub(crate) fn mark_summary_version_read_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    round: &str,
    version: i64,
    now: i64,
    request: (&str, &[u8]),
    device: &str,
) -> Result<()> {
    if tx.execute(
        "UPDATE round_summary SET read_at=? WHERE channel_id=? AND round_id=? AND version=?
           AND message_id IS NOT NULL AND read_at IS NULL
           AND version=(SELECT MAX(version) FROM round_summary WHERE channel_id=? AND round_id=?)",
        params![now, channel, round, version, channel, round],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Change::Collaboration(channel, round).append_from(tx, now, Some(request), device)?;
    Ok(())
}

/// S159: shared busy-check + range/round/version calculation for partner & responder summaries.
fn summary_scope(
    tx: &Connection,
    channel: &str,
    redo: bool,
    channel_seq: i64,
) -> Result<(String, i64, i64, i64)> {
    let busy: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM summary_job j JOIN run r ON r.id=j.run_id
         WHERE j.channel_id=? AND j.outcome='' AND r.status IN ('queued','running'))",
        [channel],
        |r| r.get(0),
    )?;
    if busy {
        return Err(Error::SummaryBusy);
    }
    if redo {
        let prev: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT round_id,range_start_seq,range_end_seq FROM round_summary
                 WHERE channel_id=? AND message_id IS NOT NULL
                 ORDER BY rowid DESC LIMIT 1",
                [channel],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((round_id, start, end)) = prev else {
            return Err(Error::Invalid);
        };
        let version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version),0)+1 FROM round_summary WHERE channel_id=? AND round_id=?",
            params![channel, round_id],
            |r| r.get(0),
        )?;
        Ok((round_id, version, start, end))
    } else {
        let start: i64 = tx.query_row(
            "SELECT COALESCE((SELECT m.channel_seq FROM round_summary r
             JOIN message m ON m.id=r.message_id
             WHERE r.channel_id=? AND r.message_id IS NOT NULL
             ORDER BY r.rowid DESC LIMIT 1),0)",
            [channel],
            |r| r.get(0),
        )?;
        let end = channel_seq;
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM message WHERE channel_id=? AND channel_seq>? AND channel_seq<=? AND kind IN ('text','cron')",
            params![channel, start, end],
            |r| r.get(0),
        )?;
        if count == 0 {
            return Err(Error::NothingToSummarize);
        }
        Ok((Uuid::new_v4().to_string(), 1, start, end))
    }
}

fn responder_model_key(model: &ResponderModel) -> &'static str {
    match model {
        ResponderModel::Deepseek => "deepseek",
        ResponderModel::Claude => "claude",
        ResponderModel::Codex => "codex",
        ResponderModel::Gemini => "gemini",
        ResponderModel::Local => "local",
        ResponderModel::Steps => "steps",
    }
}

fn responder_provider_key(provider: &ResponderProvider) -> &'static str {
    match provider {
        ResponderProvider::Deepseek => "deepseek",
        ResponderProvider::Claude => "claude",
        ResponderProvider::Codex => "codex",
        ResponderProvider::Gemini => "gemini",
        ResponderProvider::Local => "local",
    }
}

/// S159: `POST /v1/channels/{channel}/responder` — store a responder (model) reply.
/// Team channels only; kind='responder', author_id='system', author_name='system', avatar=model.
pub fn responder_reply_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    input: &ResponderReply,
    now: i64,
    request: Option<(&str, &[u8])>,
) -> Result<i64> {
    let key = &input.request_id;
    if key.is_empty() || key.len() > 256 || key.contains(char::is_control) {
        return Err(Error::Invalid);
    }
    let model = responder_model_key(&input.model);
    let text = input.text.trim();
    if text.is_empty() || text.chars().count() > 500 {
        return Err(Error::Invalid);
    }
    let kind: Option<String> = tx
        .query_row("SELECT kind FROM live_channel WHERE id=?", [channel], |r| {
            r.get(0)
        })
        .optional()?;
    match kind.as_deref() {
        None => return Err(Error::Missing),
        Some("team") => {}
        Some(_) => return Err(Error::Invalid),
    }
    let id = Uuid::new_v4().to_string();
    let seq = Change::Message(channel, &id).append(tx, now, request)?;
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,
                avatar,device_id,text,created_at,reply_to,kind)
                VALUES(?1,?2,?3,?4,'system','system',?5,'desktop',?6,?7,NULL,'responder')",
        params![id, channel, seq, key, model, text, now],
    )?;
    Ok(seq)
}

/// S159: `POST /v1/channels/{channel}/summaries/responder` — prepare a responder-written summary.
/// Busy check and range/round/version logic are the same as `start_summary_tx`.
/// Inserts only the `summary_request` trigger message; no partner run, no summary_job.
/// Idempotent by `requestId` via the `responder_summary` row.
pub fn responder_summary_start_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    input: &StartResponderSummary,
    now: i64,
) -> Result<ResponderSummaryStart> {
    require_live_channel(tx, channel)?;
    let key = &input.request_id;
    if key.is_empty() || key.len() > 256 || key.contains(char::is_control) {
        return Err(Error::Invalid);
    }
    let prior: Option<(String, String, i64, i64, i64, String)> = tx
        .query_row(
            "SELECT channel_id,round_id,version,range_start_seq,range_end_seq,request_message_id
             FROM responder_summary WHERE request_id=?",
            [key],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()?;
    if let Some((ch, round_id, version, start, end, message_id)) = prior {
        if ch != channel {
            return Err(Error::Invalid);
        }
        let prompt =
            crate::dispatch::build_summary_prompt_for(tx, channel, "回话模型", start, end)?;
        return Ok(ResponderSummaryStart {
            round_id,
            version,
            prompt,
            range_start_seq: start,
            range_end_seq: end,
            request_message_id: message_id,
        });
    }
    let channel_row: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT team_id,kind,channel_seq FROM live_channel WHERE id=?",
            [channel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((_team, kind, channel_seq)) = channel_row else {
        return Err(Error::Missing);
    };
    if kind != "team" {
        return Err(Error::Invalid);
    }
    // The team's responder switch is off -> no responder summary (the UI hides the option too,
    // but the backend enforces it for direct callers as well).
    let responder: Option<String> = tx
        .query_row(
            "SELECT t.responder FROM channel c JOIN team t ON t.id=c.team_id WHERE c.id=?",
            [channel],
            |r| r.get(0),
        )
        .optional()?;
    if responder.as_deref() == Some("off") {
        return Err(Error::Invalid);
    }
    let (round_id, version, range_start_seq, range_end_seq) =
        summary_scope(tx, channel, input.redo.unwrap_or(false), channel_seq)?;
    let text = if input.redo.unwrap_or(false) {
        "请回话模型重新总结上一份"
    } else {
        "请回话模型总结这一轮讨论"
    };
    let id = Uuid::new_v4().to_string();
    Change::Message(channel, &id).append(tx, now, None)?;
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,
                avatar,device_id,text,created_at,reply_to,kind)
                SELECT ?1,c.id,c.channel_seq,?2,p.id,p.name,p.avatar,'desktop',?3,?4,NULL,'summary_request'
                FROM channel c,profile p WHERE c.id=?5 AND p.id='owner'",
        params![id, key, text, now, channel],
    )?;
    tx.execute(
        "INSERT INTO responder_summary(request_id,channel_id,round_id,version,range_start_seq,
                range_end_seq,request_message_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
        params![
            key,
            channel,
            round_id,
            version,
            range_start_seq,
            range_end_seq,
            id,
            now
        ],
    )?;
    let prompt = crate::dispatch::build_summary_prompt_for(
        tx,
        channel,
        "回话模型",
        range_start_seq,
        range_end_seq,
    )?;
    Ok(ResponderSummaryStart {
        round_id,
        version,
        prompt,
        range_start_seq,
        range_end_seq,
        request_message_id: id,
    })
}

/// S159: `POST /v1/channels/{channel}/summaries/{round}/responder-complete`.
/// Inserts a `summary` message (author '回话模型', avatar=provider) and a
/// `round_summary` row with author_partner_id NULL, then a Collaboration event.
/// Idempotent by (channel, round, version): an existing finished summary is not re-inserted.
pub fn responder_summary_complete_tx(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    round: &str,
    input: &CompleteResponderSummary,
    now: i64,
) -> Result<i64> {
    let provider = responder_provider_key(&input.provider);
    let body = input.body.trim();
    if body.is_empty() || body.len() > MAX_TEXT {
        return Err(Error::Invalid);
    }
    let kind: Option<String> = tx
        .query_row("SELECT kind FROM live_channel WHERE id=?", [channel], |r| {
            r.get(0)
        })
        .optional()?;
    match kind.as_deref() {
        None => return Err(Error::Missing),
        Some("team") => {}
        Some(_) => return Err(Error::Invalid),
    }
    let exists: Option<String> = tx
        .query_row(
            "SELECT message_id FROM round_summary
             WHERE channel_id=? AND round_id=? AND version=? AND message_id IS NOT NULL",
            params![channel, round, input.version],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        let pending: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM responder_summary
             WHERE channel_id=? AND round_id=? AND version=?)",
            params![channel, round, input.version],
            |r| r.get(0),
        )?;
        if !pending {
            return Err(Error::Missing);
        }
        let id = Uuid::new_v4().to_string();
        Change::Message(channel, &id).append(tx, now, None)?;
        // message.request_id is NOT NULL UNIQUE; the generated message id doubles as its request id
        // (same convention as partner-written summaries in dispatch.rs).
        tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,
                    avatar,device_id,text,created_at,reply_to,kind)
                    SELECT ?1,c.id,c.channel_seq,?1,'system','回话模型',?2,'desktop',?3,?4,NULL,'summary'
                    FROM channel c WHERE c.id=?5",
            params![id, provider, body, now, channel],
        )?;
        // Copy the range recorded when the responder summary was requested so the next summary
        // starts after this round (same columns as the partner-written path).
        tx.execute(
            "INSERT INTO round_summary(channel_id,round_id,version,author_partner_id,body,
                    created_at,message_id,read_at,range_start_seq,range_end_seq)
             SELECT ?1,?2,?3,NULL,?4,?5,?6,NULL,range_start_seq,range_end_seq
             FROM responder_summary WHERE channel_id=?1 AND round_id=?2 AND version=?3",
            params![channel, round, input.version, body, now, id],
        )?;
        let seq = Change::Collaboration(channel, round).append(tx, now, None)?;
        return Ok(seq);
    }
    // Replay: no new message or summary row; return the seq of the collaboration event
    // emitted when this round was first completed so the HTTP layer can still answer 200.
    let seq: Option<i64> = tx
        .query_row(
            "SELECT seq FROM event WHERE channel_id=? AND kind='collaborationChanged' AND entity_id=?
             ORDER BY seq DESC LIMIT 1",
            params![channel, round],
            |r| r.get(0),
        )
        .optional()?;
    seq.ok_or(Error::Storage)
}

pub(crate) enum Change<'a> {
    Quota(&'a str),
    Channels(&'a str, &'a str),
    TeamList(&'a str),
    Collaboration(&'a str, &'a str),
    Imported(&'a str, &'a str),
    Activity(&'a str, &'a str, &'a str),
    Message(&'a str, &'a str),
    Draft(&'a str, i64),
    Override(&'a str, &'a str, i64),
    Partners(&'a str, i64),
    MemoryCleared(&'a str, &'a str, i64),
}
impl Change<'_> {
    pub(crate) fn append(
        self,
        db: &Connection,
        now: i64,
        request: Option<(&str, &[u8])>,
    ) -> Result<i64> {
        self.append_from(db, now, request, "desktop")
    }

    pub(crate) fn append_from(
        self,
        db: &Connection,
        now: i64,
        request: Option<(&str, &[u8])>,
        device: &str,
    ) -> Result<i64> {
        let (kind, channel, entity, partner, version) = match self {
            Self::Quota(p) => (EventKind::QuotaChanged, None, p, Some(p), 1),
            Self::TeamList(t) => (EventKind::ChannelsChanged, None, t, None, 1),
            Self::Channels(c, t) => (EventKind::ChannelsChanged, Some(c), t, None, 1),
            Self::Collaboration(c, id) => (EventKind::CollaborationChanged, Some(c), id, None, 1),
            Self::Activity(c, p, id) => (EventKind::ActivityChanged, Some(c), id, Some(p), 1),
            Self::Imported(c, t) => (EventKind::HistoryImported, Some(c), t, None, 1),
            Self::Message(c, id) => (EventKind::MessageCreated, Some(c), id, None, 1),
            Self::Draft(c, rev) => (EventKind::DraftChanged, Some(c), c, None, rev),
            Self::Override(team, p, rev) => (EventKind::OverrideChanged, None, team, Some(p), rev),
            Self::Partners(p, rev) => (EventKind::PartnersChanged, None, p, Some(p), rev),
            Self::MemoryCleared(team, p, rev) => {
                (EventKind::MemoryCleared, None, team, Some(p), rev)
            }
        };
        let channel_seq = channel
            .map(|c| {
                db.query_row(
                    "UPDATE channel SET channel_seq=channel_seq+1 WHERE id=? RETURNING channel_seq",
                    [c],
                    |r| r.get::<_, i64>(0),
                )
            })
            .transpose()?;
        let (key, digest) = request.unzip();
        let name = serde_json::to_value(kind).map_err(|_| Error::Storage)?;
        db.execute(
            "INSERT INTO event(id,channel_id,channel_seq,kind,entity_id,partner_id,version,
            device_id,created_at,request_id,digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            params![
                Uuid::new_v4().to_string(),
                channel,
                channel_seq,
                name.as_str(),
                entity,
                partner,
                version,
                device,
                now,
                key,
                digest
            ],
        )?;
        Ok(db.last_insert_rowid())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn injected_note_keeps_target_without_a_second_dispatch() {
        let mut db = Connection::open_in_memory().unwrap();
        for (i, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if i == 0 {
                db.execute_batch(include_str!("../migrations/demo.sql")).unwrap();
            }
        }
        let result = crate::commands::execute(
            &mut db,
            crate::commands::Command::Send(
                "general".into(),
                crate::wire::SendMessage {
                    request_id: "injected".into(),
                    text: "more".into(),
                    draft_revision: None,
                    recipient_ids: Some(vec!["claude".into()]),
                    reply_to_id: None,
                    attachments: None,
                    reply_excerpt: None,
                    injected_ids: None,
                    note: Some(true),
                },
            ),
        ).unwrap();
        let note = result.message.unwrap();
        assert_eq!(note.recipient_ids, Some(vec!["claude".into()]));
        assert_eq!(db.query_row("SELECT count(*) FROM run WHERE message_id=?", [note.id],
            |row| row.get::<_, i64>(0)).unwrap(), 0);
        let mixed = execute(&mut db, Command::Send("general".into(), SendMessage {
            request_id: "mixed".into(),
            text: "both".into(),
            draft_revision: None,
            recipient_ids: Some(vec!["codex".into()]),
            reply_excerpt: None,
            injected_ids: Some(vec!["claude".into()]),
            reply_to_id: None,
            attachments: None,
            note: None,
        })).unwrap().message.unwrap();
        let mut targets = mixed.recipient_ids.unwrap();
        targets.sort();
        assert_eq!(targets, ["claude", "codex"]);
        assert_eq!(db.query_row("SELECT group_concat(partner_id) FROM run WHERE message_id=?",
            [mixed.id], |row| row.get::<_, String>(0)).unwrap(), "codex");
    }

    #[test]
    fn late_failure_rolls_back_message_cursor_draft_and_key() {
        let mut conn = Connection::open_in_memory().unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch("INSERT INTO draft VALUES ('general','desktop','test',1);
        CREATE TRIGGER fail BEFORE UPDATE ON draft BEGIN SELECT RAISE(ABORT,'simulated failure'); END;").unwrap();
        let send = || {
            Command::Send(
                "general".into(),
                SendMessage {
                    request_id: "retry".into(),
                    text: "test".into(),
                    draft_revision: Some(1),
                    recipient_ids: None,
                    reply_to_id: None,
                    attachments: None,
                    reply_excerpt: None,
                    injected_ids: None,
                    note: None,
                },
            )
        };
        assert!(matches!(execute(&mut conn, send()), Err(Error::Storage)));
        assert_eq!(seq(&conn).unwrap(), 0);
        assert!(
            messages(&conn, "general", None, 10)
                .unwrap()
                .items
                .is_empty()
        );
        assert_eq!(draft(&conn, "general").unwrap().text, "test");
        conn.execute_batch("DROP TRIGGER fail").unwrap();
        let reply = execute(&mut conn, send()).unwrap();
        assert_eq!(reply.seq, 1);
        assert_eq!(reply.channel_seq, Some(1));
        assert_eq!(seq(&conn).unwrap(), 2);
    }

    fn mem() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn
    }
    fn send(
        conn: &mut Connection,
        channel: &str,
        request: &str,
        text: &str,
        reply_to_id: Option<&str>,
    ) -> Result<Event> {
        execute(
            conn,
            Command::Send(
                channel.into(),
                SendMessage {
                    request_id: request.into(),
                    text: text.into(),
                    draft_revision: None,
                    recipient_ids: None,
                    reply_to_id: reply_to_id.map(str::to_owned),
                    attachments: None,
                    reply_excerpt: None,
                    injected_ids: None,
                    note: None,
                },
            ),
        )
    }

    #[test]
    fn selection_quote_is_optional_bounded_and_keeps_the_original_preview() {
        let mut conn = mem();
        let original = send(&mut conn, "general", "orig", "**原文**", None).unwrap().message.unwrap();
        for (key, target, excerpt) in [
            ("selected", Some(original.id.clone()), Some(format!("  片\n段\u{7f}{} ", "甲".repeat(210)))),
            ("blank", Some(original.id.clone()), Some(" \t ".to_owned())),
            ("ignored", None, Some("ignored".to_owned())),
        ] {
            let message = execute(&mut conn, Command::Send("general".into(), SendMessage {
                request_id: key.into(),
                text: "reply".into(),
                draft_revision: None,
                recipient_ids: None,
                reply_to_id: target,
                reply_excerpt: excerpt,
                attachments: None,
                note: None,
                injected_ids: None,
            })).unwrap().message.unwrap();
            let page = crate::db::messages(&conn, "general", None, 20).unwrap();
            let row = page.items.iter().find(|m| m.id == message.id).unwrap();
            if key == "ignored" {
                assert!(row.reply_to.is_none());
                let saved: Option<String> = conn.query_row(
                    "SELECT reply_excerpt FROM message WHERE id=?", [&row.id], |r| r.get(0)
                ).unwrap();
                assert!(saved.is_none());
                continue;
            }
            for q in [row.reply_to.as_ref().unwrap(), message.reply_to.as_ref().unwrap()] {
                assert_eq!(q.text, "**原文**");
                assert_eq!(q.excerpt, (key == "selected").then(|| format!("片段{}", "甲".repeat(198))));
            }
        }
    }

    #[test]
    fn quote_reply_round_trips_through_message_and_event_reads() {
        let mut conn = mem();
        let first = send(&mut conn, "general", "req-1", "第一则原文", None).unwrap();
        let first_message = first.message.clone().unwrap();
        assert!(first_message.reply_to.is_none());
        let first_id = first_message.id.clone();
        // Spaces around the id are trimmed before validation/storage.
        let second = send(
            &mut conn,
            "general",
            "req-2",
            "回覆引用",
            Some(&format!("  {first_id}  ")),
        )
        .unwrap();
        let quote = second
            .message
            .as_ref()
            .unwrap()
            .reply_to
            .clone()
            .expect("replyTo on the created message");
        assert_eq!(quote.id, first_id);
        assert_eq!(quote.channel_seq, 1);
        assert_eq!(quote.author_id, "owner");
        assert_eq!(quote.author_name, "You");
        assert_eq!(quote.text, "第一则原文");

        let page = messages(&conn, "general", None, 10).unwrap();
        let m2 = page.items.iter().find(|m| m.channel_seq == 2).unwrap();
        assert_eq!(m2.reply_to.as_ref().unwrap().id, first_id);
        assert_eq!(m2.reply_to.as_ref().unwrap().text, "第一则原文");
        let m1 = page.items.iter().find(|m| m.channel_seq == 1).unwrap();
        assert!(m1.reply_to.is_none());

        let events = events(&conn, 0, BATCH).unwrap();
        let created: Vec<&Event> = events
            .items
            .iter()
            .filter(|e| matches!(e.kind, EventKind::MessageCreated))
            .collect();
        assert_eq!(created.len(), 2);
        assert!(created[0].message.as_ref().unwrap().reply_to.is_none());
        let event_quote = created[1]
            .message
            .as_ref()
            .unwrap()
            .reply_to
            .as_ref()
            .unwrap();
        assert_eq!(event_quote.id, first_id);
        assert_eq!(event_quote.channel_seq, 1);

        // Replaying the same requestId + replyToId is idempotent.
        let replay = send(
            &mut conn,
            "general",
            "req-2",
            "回覆引用",
            Some(&format!("  {first_id}  ")),
        )
        .unwrap();
        assert_eq!(replay.seq, second.seq);
        assert_eq!(messages(&conn, "general", None, 10).unwrap().items.len(), 2);
    }

    #[test]
    fn quote_reply_rejects_missing_or_cross_channel_target_and_quote_only_text() {
        let mut conn = mem();
        let first = send(&mut conn, "general", "req-1", "原文", None).unwrap();
        let first_id = first.message.unwrap().id;
        // Unknown target.
        assert!(matches!(
            send(
                &mut conn,
                "general",
                "req-2",
                "回覆",
                Some("no-such-message")
            ),
            Err(Error::Invalid)
        ));
        // A quote alone (empty or whitespace-only text) is never allowed.
        assert!(matches!(
            send(&mut conn, "general", "req-3", "", Some(&first_id)),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            send(&mut conn, "general", "req-3", "   \n", Some(&first_id)),
            Err(Error::Invalid)
        ));
        // Target in another channel.
        conn.execute_batch(
            "INSERT INTO channel(id,team_id,name,kind) VALUES('random','home','Random','team')",
        )
        .unwrap();
        let other = send(&mut conn, "random", "req-4", "另一频道", None).unwrap();
        let other_id = other.message.unwrap().id;
        assert!(matches!(
            send(&mut conn, "general", "req-5", "回覆", Some(&other_id)),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            send(&mut conn, "random", "req-6", "回覆", Some(&first_id)),
            Err(Error::Invalid)
        ));
        // Rejected attempts leave no rows behind and do not advance the channel cursor.
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM message", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
        let general_seq: i64 = conn
            .query_row(
                "SELECT channel_seq FROM channel WHERE id='general'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(general_seq, 1);

        // Blank or missing reply ids mean "no quote".
        let blank = send(&mut conn, "general", "req-7", "没引用", Some("  \t ")).unwrap();
        assert!(blank.message.unwrap().reply_to.is_none());
        let none = send(&mut conn, "general", "req-8", "也没引用", None).unwrap();
        assert!(none.message.unwrap().reply_to.is_none());
    }

    #[test]
    fn quote_target_still_resolves_after_memory_is_forgotten() {
        let mut conn = mem();
        let first = send(&mut conn, "general", "req-1", "被忘掉的原文", None).unwrap();
        let first_id = first.message.unwrap().id;
        // Record a memory cutoff past the quoted message (what forget does to reads).
        conn.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('p1','desktop','anthropic','Claude','anthropic');
             INSERT INTO membership(team_id,partner_id) VALUES('home','p1');
             INSERT INTO memory_cutoff(channel_id,partner_id,channel_seq) VALUES('general','p1',1);",
        )
        .unwrap();
        let reply = send(&mut conn, "general", "req-2", "忘掉后引用", Some(&first_id)).unwrap();
        let quote = reply.message.unwrap().reply_to.unwrap();
        assert_eq!(quote.id, first_id);
        assert_eq!(quote.text, "被忘掉的原文");

        let page = messages(&conn, "general", None, 10).unwrap();
        let quoted = page
            .items
            .iter()
            .find(|m| m.channel_seq == 2)
            .unwrap()
            .reply_to
            .as_ref()
            .unwrap();
        assert_eq!(quoted.author_name, "You");
        assert_eq!(quoted.text, "被忘掉的原文");
    }

    fn att_root(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("tellurion-s63-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
    fn seed_attachment(
        conn: &Connection,
        root: &std::path::Path,
        id: &str,
        name: &str,
        mime: &str,
        bytes: &[u8],
        excerpt: Option<&str>,
        chars: i64,
    ) {
        let sha = crate::storage::sha256_hex(bytes);
        conn.execute(
            "INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,1)",
            params![id, sha, name, mime, bytes.len() as i64, excerpt, chars],
        )
        .unwrap();
        crate::storage::write_blob(root, &sha, bytes).unwrap();
    }
    fn seed_row_only(conn: &Connection, id: &str, name: &str, mime: &str, bytes: i64) {
        let sha = crate::storage::sha256_hex(id.as_bytes());
        conn.execute(
            "INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
             VALUES(?1,?2,?3,?4,?5,NULL,0,1)",
            params![id, sha, name, mime, bytes],
        )
        .unwrap();
    }
    fn sparse_blob_row(conn: &Connection, root: &std::path::Path, id: &str, size: u64) {
        seed_row_only(conn, id, "note.txt", "text/plain", size as i64);
        let sha = crate::storage::sha256_hex(id.as_bytes());
        let dir = root.join(&sha[..2]);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::File::create(dir.join(&sha))
            .unwrap()
            .set_len(size)
            .unwrap();
    }
    fn send_att(
        conn: &mut Connection,
        root: &std::path::Path,
        channel: &str,
        request: &str,
        text: &str,
        reply_to_id: Option<&str>,
        attachments: Option<Vec<&str>>,
    ) -> Result<Event> {
        execute_in(
            conn,
            Command::Send(
                channel.into(),
                SendMessage {
                    request_id: request.into(),
                    text: text.into(),
                    draft_revision: None,
                    recipient_ids: None,
                    reply_to_id: reply_to_id.map(str::to_owned),
                    attachments: attachments.map(|v| v.into_iter().map(str::to_owned).collect()),
                    reply_excerpt: None,
                    injected_ids: None,
                    note: None,
                },
            ),
            Some(root),
        )
    }

    #[test]
    fn attachment_only_message_round_trips_metadata_through_reads() {
        let mut conn = mem();
        let root = att_root("roundtrip");
        seed_attachment(
            &conn,
            &root,
            "a1",
            "note.txt",
            "text/plain",
            b"hello",
            Some("摘录"),
            12,
        );
        seed_attachment(
            &conn,
            &root,
            "a2",
            "pic.png",
            "image/png",
            b"\x89PNG\r\n",
            None,
            0,
        );

        let event = send_att(
            &mut conn,
            &root,
            "general",
            "req-att",
            "",
            None,
            Some(vec!["a1", "a2"]),
        )
        .unwrap();
        let message = event.message.clone().unwrap();
        assert_eq!(message.text, "");
        let list = message.attachments.as_ref().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "a1");
        assert_eq!(list[0].name, "note.txt");
        assert_eq!(list[0].mime, "text/plain");
        assert_eq!(list[0].bytes, 5);
        assert!(matches!(list[0].kind, AttachmentKind::File));
        assert_eq!(list[0].text_chars, Some(12));
        assert_eq!(list[1].id, "a2");
        assert_eq!(list[1].mime, "image/png");
        assert!(matches!(list[1].kind, AttachmentKind::Image));
        assert_eq!(list[1].text_chars, None);

        let page = messages(&conn, "general", None, 10).unwrap();
        let got = &page.items[0];
        assert_eq!(got.attachments.as_ref().unwrap()[1].mime, "image/png");
        assert_eq!(got.attachments.as_ref().unwrap()[0].id, "a1");

        let events = events(&conn, 0, 10).unwrap();
        let ev = events.items.iter().find(|e| e.message.is_some()).unwrap();
        assert_eq!(
            ev.message
                .as_ref()
                .unwrap()
                .attachments
                .as_ref()
                .unwrap()
                .len(),
            2
        );

        // A plain message carries no attachments field at all.
        let plain = send(&mut conn, "general", "req-plain", "没有附件", None).unwrap();
        assert!(plain.message.unwrap().attachments.is_none());

        // Retrying the same requestId returns the same event and does not bind twice.
        let replay = send_att(
            &mut conn,
            &root,
            "general",
            "req-att",
            "",
            None,
            Some(vec!["a1", "a2"]),
        )
        .unwrap();
        assert_eq!(replay.id, event.id);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM message_attachment", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn attachment_limits_and_ownership_rules_are_enforced() {
        let mut conn = mem();
        let root = att_root("limits");
        for id in ["a1", "a2", "a3", "a4", "a5", "a6"] {
            seed_attachment(
                &conn,
                &root,
                id,
                "note.txt",
                "text/plain",
                format!("body-{id}").as_bytes(),
                None,
                0,
            );
        }
        // Unknown id.
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-missing",
                "hi",
                None,
                Some(vec!["nope"])
            ),
            Err(Error::Invalid)
        ));
        // Row exists but its blob was never uploaded.
        seed_row_only(&conn, "no-blob", "note.txt", "text/plain", 3);
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-noblob",
                "hi",
                None,
                Some(vec!["no-blob"])
            ),
            Err(Error::Invalid)
        ));
        // The same id twice in one message.
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-dup",
                "hi",
                None,
                Some(vec!["a1", "a1"])
            ),
            Err(Error::Invalid)
        ));
        // More than five attachments.
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-six",
                "hi",
                None,
                Some(vec!["a1", "a2", "a3", "a4", "a5", "a6"])
            ),
            Err(Error::Invalid)
        ));
        // A quote alone, with no text and no attachment, is still refused.
        let first = send(&mut conn, "general", "r-first", "原文", None).unwrap();
        let first_id = first.message.unwrap().id;
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-quoteonly",
                "   ",
                Some(&first_id),
                None
            ),
            Err(Error::Invalid)
        ));
        // Blank text is fine once there are attachments; five is the max, bound in order.
        let ok = send_att(
            &mut conn,
            &root,
            "general",
            "r-five",
            "   ",
            None,
            Some(vec!["a1", "a2", "a3", "a4", "a5"]),
        )
        .unwrap();
        let list = ok.message.unwrap().attachments.unwrap();
        assert_eq!(list.len(), 5);
        assert_eq!(list[2].id, "a3");
        // Already bound to a message: cannot be attached to another one.
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-rebind",
                "hi",
                None,
                Some(vec!["a1"])
            ),
            Err(Error::Invalid)
        ));
        // A quote plus an attachment with no text is fine: the attachment is the content.
        let quoted = send_att(
            &mut conn,
            &root,
            "general",
            "r-quote-att",
            "",
            Some(&first_id),
            Some(vec!["a6"]),
        )
        .unwrap();
        let qm = quoted.message.unwrap();
        assert_eq!(qm.reply_to.unwrap().id, first_id);
        assert_eq!(qm.attachments.unwrap()[0].id, "a6");
        // The refused sends left no bindings behind.
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM message_attachment", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 6);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn attachment_total_size_is_capped_at_50_mib() {
        let mut conn = mem();
        let root = att_root("size");
        const MIB: u64 = 1024 * 1024;
        // 15 + 15 + 15 + 2.5 + 2.5 = exactly 50 MiB across 5 attachments: allowed.
        for id in ["b1", "b2", "b3"] {
            sparse_blob_row(&conn, &root, id, 15 * MIB);
        }
        sparse_blob_row(&conn, &root, "t1", 5 * MIB / 2);
        sparse_blob_row(&conn, &root, "t2", 5 * MIB / 2);
        let ok = send_att(
            &mut conn,
            &root,
            "general",
            "r-50",
            "",
            None,
            Some(vec!["b1", "b2", "b3", "t1", "t2"]),
        )
        .unwrap();
        assert_eq!(ok.message.unwrap().attachments.unwrap().len(), 5);

        // 15 + 15 + 15 + 5 + 1 byte = 50 MiB + 1 byte: refused (still only 5 attachments).
        for id in ["c1", "c2", "c3"] {
            sparse_blob_row(&conn, &root, id, 15 * MIB);
        }
        sparse_blob_row(&conn, &root, "u1", 5 * MIB);
        sparse_blob_row(&conn, &root, "u2", 1);
        assert!(matches!(
            send_att(
                &mut conn,
                &root,
                "general",
                "r-50plus1",
                "",
                None,
                Some(vec!["c1", "c2", "c3", "u1", "u2"])
            ),
            Err(Error::Invalid)
        ));
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM message_attachment", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 5);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn attachments_survive_forget_cutoffs() {
        let mut conn = mem();
        let root = att_root("forget");
        seed_attachment(
            &conn,
            &root,
            "a1",
            "note.txt",
            "text/plain",
            b"kept",
            Some("保留"),
            2,
        );
        let event = send_att(
            &mut conn,
            &root,
            "general",
            "r-att",
            "",
            None,
            Some(vec!["a1"]),
        )
        .unwrap();
        let id = event.message.unwrap().id;
        conn.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('p1','desktop','anthropic','Claude','anthropic');
             INSERT INTO membership(team_id,partner_id) VALUES('home','p1');
             INSERT INTO memory_cutoff(channel_id,partner_id,channel_seq) VALUES('general','p1',1);",
        )
        .unwrap();
        let page = messages(&conn, "general", None, 10).unwrap();
        let m = page.items.iter().find(|m| m.id == id).unwrap();
        let list = m.attachments.as_ref().unwrap();
        assert_eq!(list[0].id, "a1");
        assert_eq!(list[0].text_chars, Some(2));
        let ev = events(&conn, 0, 10).unwrap();
        assert!(ev.items.iter().any(|e| {
            e.message
                .as_ref()
                .and_then(|m| m.attachments.as_ref())
                .is_some_and(|l| l[0].id == "a1")
        }));
        std::fs::remove_dir_all(&root).ok();
    }

    fn summary_members() -> Connection {
        let conn = mem();
        conn.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
               ('codex','desktop','openai','Codex','openai'),
               ('claude','desktop','anthropic','Claude','anthropic'),
               ('gemini','desktop','google','Gemini','google'),
               ('outsider','desktop','openai','Outsider','openai');
             INSERT INTO membership(team_id,partner_id,nickname) VALUES('home','codex','小克');
             INSERT INTO membership(team_id,partner_id) VALUES('home','claude'),('home','gemini');
             INSERT INTO channel(id,team_id,kind,partner_id,name)
               VALUES('dm-codex','home','direct','codex','Codex');",
        )
        .unwrap();
        conn
    }

    fn channel_seq(conn: &Connection, channel: &str) -> i64 {
        conn.query_row(
            "SELECT channel_seq FROM channel WHERE id=?",
            [channel],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn seed_messages(conn: &Connection, channel: &str, texts: &[&str]) -> i64 {
        let mut current = channel_seq(conn, channel);
        for text in texts {
            current += 1;
            let request = format!("seed-{channel}-{current}");
            conn.execute(
                "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
                 VALUES(?1,?2,?3,?4,'owner','You','owner','desktop',?5,?3)",
                params![
                    format!("seed-msg-{channel}-{current}"),
                    channel,
                    current,
                    request,
                    text
                ],
            )
            .unwrap();
        }
        conn.execute(
            "UPDATE channel SET channel_seq=?1 WHERE id=?2",
            params![current, channel],
        )
        .unwrap();
        current
    }

    fn start_summary_cmd(
        channel: &str,
        request: &str,
        partner: &str,
        redo: Option<bool>,
    ) -> Command {
        Command::StartSummary(
            channel.into(),
            StartSummary {
                request_id: request.into(),
                partner_id: partner.into(),
                redo,
            },
        )
    }

    fn read_summary_cmd(channel: &str, round: &str, request: &str) -> Command {
        Command::MarkSummaryRead(
            channel.into(),
            round.into(),
            MarkSummaryRead {
                request_id: request.into(),
            },
        )
    }

    fn summary_update(
        phase: crate::wire::ActivityPhase,
        text: Option<&str>,
    ) -> crate::dispatch::Update {
        crate::dispatch::Update {
            phase,
            steps: Vec::new(),
            text: text.map(str::to_owned),
            model: None,
            billing: None,
            input: None,
            output: None,
            cache_read: None,
            limit: None,
            peer_mentions: false,
        }
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn start_summary_creates_trigger_message_summary_run_job_and_event() {
        use crate::wire::EventKind;
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        let end_before = channel_seq(&conn, "general");
        let seq_before = seq(&conn).unwrap();
        let event = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        assert!(matches!(event.kind, EventKind::CollaborationChanged));
        assert_eq!(event.channel_id.as_deref(), Some("general"));
        assert!(event.seq > seq_before);
        let page = messages(&conn, "general", None, 50).unwrap();
        let trigger = page
            .items
            .iter()
            .find(|m| m.kind.as_deref() == Some("summary_request"))
            .expect("trigger message");
        assert_eq!(trigger.text, "请小克总结这一轮讨论");
        assert_eq!(trigger.author_id, "owner");
        assert_eq!(trigger.request_id, "sum-1");
        assert_eq!(trigger.channel_seq, end_before + 1);
        // The trigger message is only addressed to the chosen partner.
        let recipients: Vec<String> = conn
            .prepare("SELECT partner_id FROM recipient WHERE message_id=? ORDER BY partner_id")
            .unwrap()
            .query_map([&trigger.id], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(recipients, vec!["codex".to_string()]);
        // Exactly one summary run, queued, for the chosen partner, kind='summary'.
        let runs: Vec<(String, String, String, String)> = conn
            .prepare("SELECT id,partner_id,kind,status FROM run WHERE message_id=?")
            .unwrap()
            .query_map([&trigger.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].1, "codex");
        assert_eq!(runs[0].2, "summary");
        assert_eq!(runs[0].3, "queued");
        let job: (String, i64, String, i64, i64, String) = conn
            .query_row(
                "SELECT round_id,version,author_partner_id,range_start_seq,range_end_seq,outcome
                 FROM summary_job WHERE run_id=?",
                [&runs[0].0],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert!(!job.0.is_empty());
        assert_eq!(job.1, 1);
        assert_eq!(job.2, "codex");
        assert_eq!(job.3, 0);
        assert_eq!(job.4, end_before);
        assert_eq!(job.5, "");
        // Events since seq_before: messageCreated for the trigger plus collaborationChanged.
        let evs = events(&conn, seq_before, 50).unwrap();
        assert!(evs.items.iter().any(|e| {
            matches!(e.kind, EventKind::MessageCreated)
                && e.message.as_ref().is_some_and(|m| {
                    m.id == trigger.id && m.kind.as_deref() == Some("summary_request")
                })
        }));
        assert!(evs.items.iter().any(|e| {
            matches!(e.kind, EventKind::CollaborationChanged) && e.entity_id == job.0
        }));
    }

    #[test]
    fn start_summary_request_id_replays_same_event_and_rejects_reuse() {
        use crate::wire::EventKind;
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        let first = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        assert!(matches!(first.kind, EventKind::CollaborationChanged));
        let seq_after_first = seq(&conn).unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            1
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='summary'"),
            1
        );
        // Same request id, same body: same event, nothing new written.
        let again = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        assert_eq!(again.seq, first.seq);
        assert_eq!(again.id, first.id);
        assert_eq!(seq(&conn).unwrap(), seq_after_first);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            1
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='summary'"),
            1
        );
        // Same request id, different body: REQUEST_ID_REUSED.
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "claude", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(
            matches!(err, Error::KeyReuse),
            "expected key reuse, got {err:?}"
        );
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", Some(true)),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(
            matches!(err, Error::KeyReuse),
            "expected key reuse, got {err:?}"
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
    }

    #[test]
    fn start_summary_validates_channel_partner_and_kind() {
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论"]);
        let seq_before = seq(&conn).unwrap();
        // Unknown partner.
        let err = execute(&mut conn, start_summary_cmd("general", "v1", "ghost", None))
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        // Existing partner that is not a member of the channel's team.
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "v2", "outsider", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        // Blank partner id.
        let err = execute(&mut conn, start_summary_cmd("general", "v3", "", None))
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        // Missing channel (404).
        let err = execute(&mut conn, start_summary_cmd("nope", "v4", "codex", None))
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(err, Error::Missing), "{err:?}");
        // Direct chats cannot be summarized.
        let err = execute(
            &mut conn,
            start_summary_cmd("dm-codex", "v5", "codex", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        // Nothing was written and no event was emitted.
        assert_eq!(seq(&conn).unwrap(), seq_before);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 0);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            0
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='summary'"),
            0
        );
    }

    #[test]
    fn start_summary_rejects_busy_channel_and_allows_next_round_after_completion() {
        use crate::wire::{ActivityPhase, EventKind};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        let first = execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        assert!(matches!(first.kind, EventKind::CollaborationChanged));
        let seq_busy = seq(&conn).unwrap();
        // Another summary (even with a different partner) is refused while one is active.
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "sum-2", "claude", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::SummaryBusy), "{err:?}");
        assert_eq!(seq(&conn).unwrap(), seq_busy);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            1
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='summary'"),
            1
        );
        // Finish the job.
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 已完成")),
        )
        .unwrap();
        let summary_message_seq: i64 = conn
            .query_row(
                "SELECT channel_seq FROM message WHERE kind='summary' ORDER BY channel_seq DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let first_round: String = conn
            .query_row(
                "SELECT round_id FROM summary_job WHERE outcome='completed'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // No new discussion since the last summary: nothing to summarize, nothing written.
        let seq_empty = seq(&conn).unwrap();
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "sum-3", "claude", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::NothingToSummarize), "{err:?}");
        assert_eq!(seq(&conn).unwrap(), seq_empty);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            1
        );
        // A new message makes the next round possible.
        seed_messages(&conn, "general", &["第三句讨论"]);
        let end_before = channel_seq(&conn, "general");
        let second = execute(
            &mut conn,
            start_summary_cmd("general", "sum-4", "claude", None),
        )
        .unwrap();
        assert!(matches!(second.kind, EventKind::CollaborationChanged));
        let (round_id, version, author, start, end): (String, i64, String, i64, i64) = conn
            .query_row(
                "SELECT round_id,version,author_partner_id,range_start_seq,range_end_seq
                 FROM summary_job WHERE outcome=''",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_ne!(round_id, first_round);
        assert_eq!(version, 1);
        assert_eq!(author, "claude");
        assert_eq!(start, summary_message_seq);
        assert_eq!(end, end_before);
        // Display name falls back to partner.name when the membership has no nickname.
        let trigger_text: String = conn
            .query_row(
                "SELECT text FROM message WHERE kind='summary_request' ORDER BY channel_seq DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trigger_text, "请Claude总结这一轮讨论");
    }

    #[test]
    fn start_summary_with_no_text_in_range_is_nothing_to_summarize() {
        let mut conn = summary_members();
        let seq_before = seq(&conn).unwrap();
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "empty-1", "codex", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::NothingToSummarize), "{err:?}");
        // A summary message in range does not count as discussion either.
        conn.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
             VALUES('old-sum','general',1,'seed-old-sum','owner','You','owner','desktop','## 结论\n旧总结','1','summary');
             UPDATE channel SET channel_seq=1 WHERE id='general';",
        )
        .unwrap();
        let seq_before2 = seq(&conn).unwrap();
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "empty-2", "codex", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::NothingToSummarize), "{err:?}");
        assert_eq!(seq(&conn).unwrap(), seq_before);
        assert_eq!(seq(&conn).unwrap(), seq_before2);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 0);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='summary_request'"
            ),
            0
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='summary'"),
            0
        );
        // Once there is text in range it succeeds.
        seed_messages(&conn, "general", &["真正的讨论"]);
        let ok = execute(
            &mut conn,
            start_summary_cmd("general", "empty-3", "codex", None),
        )
        .unwrap();
        assert!(matches!(
            ok.kind,
            crate::wire::EventKind::CollaborationChanged
        ));
    }

    #[test]
    fn start_summary_counts_cron_messages_as_discussion() {
        let mut conn = summary_members();
        // A cron-triggered message alone is enough discussion to start a summary.
        // Without `kind IN ('text','cron')` this would be NothingToSummarize.
        conn.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
             VALUES('cron-1','general',1,'cron:test:1','owner','You','owner','desktop','定时任务提醒',1,'cron');
             UPDATE channel SET channel_seq=1 WHERE id='general';",
        )
        .unwrap();
        let out = execute(
            &mut conn,
            start_summary_cmd("general", "cron-sum-1", "codex", None),
        )
        .unwrap();
        assert!(matches!(
            out.kind,
            crate::wire::EventKind::CollaborationChanged
        ));
        let (start, end): (i64, i64) = conn
            .query_row(
                "SELECT range_start_seq, range_end_seq FROM summary_job",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .unwrap();
        assert_eq!(start, 0);
        assert_eq!(end, 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM summary_job"), 1);
    }

    #[test]
    fn redo_summary_reuses_round_id_bumps_version_and_copies_range() {
        use crate::wire::{ActivityPhase, EventKind};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 第一版")),
        )
        .unwrap();
        let (round1, start1, end1, body1): (String, i64, i64, String) = conn
            .query_row(
                "SELECT round_id,range_start_seq,range_end_seq,body FROM round_summary
                 WHERE channel_id='general'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(body1, "## 结论\n- 第一版");
        // Redo works without any new discussion: same round, version+1, copied range.
        let redo = execute(
            &mut conn,
            start_summary_cmd("general", "sum-redo", "claude", Some(true)),
        )
        .unwrap();
        assert!(matches!(redo.kind, EventKind::CollaborationChanged));
        let (round2, version, author, start, end, outcome): (
            String,
            i64,
            String,
            i64,
            i64,
            String,
        ) = conn
            .query_row(
                "SELECT round_id,version,author_partner_id,range_start_seq,range_end_seq,outcome
                 FROM summary_job WHERE outcome=''",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(round2, round1);
        assert_eq!(version, 2);
        assert_eq!(author, "claude");
        assert_eq!(start, start1);
        assert_eq!(end, end1);
        assert_eq!(outcome, "");
        let trigger_text: String = conn
            .query_row(
                "SELECT text FROM message WHERE kind='summary_request' ORDER BY channel_seq DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trigger_text, "请Claude重新总结上一份");
        // The new job's prompt still covers the copied range, not summary messages.
        let job2 = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("redo summary job");
        assert!(job2.text.contains("#1 You：第一句讨论"));
        assert!(job2.text.contains("#2 You：第二句讨论"));
        assert!(!job2.text.contains("## 结论\n- 第一版"));
        crate::dispatch::update(
            &mut conn,
            &job2.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 第二版")),
        )
        .unwrap();
        // Collaboration exposes only the latest version of the round.
        let rows = crate::collaboration_reads::summaries(&conn, "general", 100).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].round_id, round1);
        assert_eq!(rows[0].version, 2);
        assert_eq!(rows[0].body, "## 结论\n- 第二版");
        assert_eq!(rows[0].author_partner_id.as_deref(), Some("claude"));
        assert!(rows[0].read_at.is_none());
        assert_eq!(rows[0].range_start_seq, start1);
        assert_eq!(rows[0].range_end_seq, end1);
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&conn, "general").unwrap(),
            1
        );
        // Redo without any previous summary is invalid.
        let mut fresh = summary_members();
        seed_messages(&fresh, "general", &["有讨论但没有总结"]);
        let err = execute(
            &mut fresh,
            start_summary_cmd("general", "redo-none", "codex", Some(true)),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        assert_eq!(count(&fresh, "SELECT COUNT(*) FROM summary_job"), 0);
    }

    #[test]
    fn completed_summary_update_writes_message_and_summary_row_together() {
        use crate::wire::{ActivityPhase, EventKind};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        let end_before = channel_seq(&conn, "general");
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        for heading in crate::dispatch::SUMMARY_SECTIONS {
            assert_eq!(job.text.lines().filter(|line| *line == heading).count(), 1);
        }
        assert!(job.text.contains("#1 You：第一句讨论"));
        assert!(job.text.contains("#2 You：第二句讨论"));
        let seq_before = seq(&conn).unwrap();
        let body = "## 结论\n- 大家同意 A\n\n## 还没决定的事\n- 无\n\n## 下一步\n- 开始做";
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some(body)),
        )
        .unwrap();
        // Reply message carries kind='summary' and the partner identity.
        let page = messages(&conn, "general", None, 50).unwrap();
        let reply = page
            .items
            .iter()
            .find(|m| m.kind.as_deref() == Some("summary"))
            .expect("summary message");
        assert_eq!(reply.text, body);
        assert_eq!(reply.author_id, "codex");
        assert_eq!(reply.author_name, "Codex");
        assert!(reply.channel_seq > end_before + 1);
        // round_summary row points at that message and copies the range.
        let row: (String, i64, String, String, Option<i64>, i64, i64) = conn
            .query_row(
                "SELECT body,version,author_partner_id,message_id,read_at,range_start_seq,range_end_seq
                 FROM round_summary WHERE channel_id='general'",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, body);
        assert_eq!(row.1, 1);
        assert_eq!(row.2, "codex");
        assert_eq!(row.3, reply.id);
        assert!(row.4.is_none());
        assert_eq!(row.5, 0);
        assert_eq!(row.6, end_before);
        let outcome: String = conn
            .query_row(
                "SELECT outcome FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(outcome, "completed");
        // Same transaction emitted messageCreated (with kind) and collaborationChanged.
        let evs = events(&conn, seq_before, 50).unwrap();
        assert!(evs.items.iter().any(|e| {
            matches!(e.kind, EventKind::MessageCreated)
                && e.message
                    .as_ref()
                    .is_some_and(|m| m.id == reply.id && m.kind.as_deref() == Some("summary"))
        }));
        assert!(evs.items.iter().any(|e| {
            matches!(e.kind, EventKind::CollaborationChanged)
                && e.channel_id.as_deref() == Some("general")
        }));
        // Collaboration panel reflects it immediately.
        let panel = crate::collaboration::panel(
            &conn,
            "general",
            None,
            None,
            crate::http::DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        let panel = serde_json::to_value(&panel).unwrap();
        assert_eq!(panel["unreadSummaries"], 1);
        let summaries = panel["summaries"].as_array().unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0]["body"], body);
        assert_eq!(summaries[0]["messageId"], reply.id);
        assert_eq!(summaries[0]["authorPartnerId"], "codex");
        assert!(summaries[0]["readAt"].is_null());
        assert_eq!(summaries[0]["rangeStartSeq"], 0);
        assert_eq!(summaries[0]["rangeEndSeq"], end_before);
    }

    #[test]
    fn completed_summary_update_with_empty_text_is_invalid_and_keeps_job_pending() {
        use crate::wire::ActivityPhase;
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        for empty in [None, Some(""), Some("   "), Some("\n\t ")] {
            let err = crate::dispatch::update(
                &mut conn,
                &job.run_id,
                summary_update(ActivityPhase::Completed, empty),
            )
            .map(|_| ())
            .unwrap_err();
            assert!(matches!(err, Error::Invalid), "empty {empty:?} -> {err:?}");
        }
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM round_summary"), 0);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='summary'"),
            0
        );
        let outcome: String = conn
            .query_row(
                "SELECT outcome FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(outcome, "");
        // The same run can still complete with real text afterwards.
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 好了")),
        )
        .unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM round_summary"), 1);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='summary'"),
            1
        );
    }

    #[test]
    fn failed_and_interrupted_summary_jobs_record_outcome_without_writing_rows() {
        use crate::wire::ActivityPhase;
        // Failed
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Failed, None),
        )
        .unwrap();
        let outcome: String = conn
            .query_row(
                "SELECT outcome FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(outcome, "failed");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM round_summary"), 0);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='summary'"),
            0
        );
        // A failed job no longer blocks the channel.
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-2", "claude", None),
        )
        .unwrap();
        let job2 = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("second summary job");
        crate::dispatch::interrupt(&mut conn, &job2.run_id).unwrap();
        let outcome2: String = conn
            .query_row(
                "SELECT outcome FROM summary_job WHERE run_id=?",
                [&job2.run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(outcome2, "interrupted");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM round_summary"), 0);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='summary'"),
            0
        );
        // An interrupted job no longer blocks the channel either.
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-3", "claude", None),
        )
        .unwrap();
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM summary_job WHERE outcome=''"),
            1
        );
    }

    #[test]
    fn duplicate_completed_summary_update_writes_no_second_row_or_message() {
        use crate::wire::ActivityPhase;
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn)
            .unwrap()
            .expect("summary job");
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 第一份")),
        )
        .unwrap();
        let err = crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 第二份")),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Revision), "{err:?}");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM round_summary"), 1);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='summary'"),
            1
        );
        let body: String = conn
            .query_row("SELECT body FROM round_summary", [], |r| r.get(0))
            .unwrap();
        assert_eq!(body, "## 结论\n- 第一份");
        let outcome: String = conn
            .query_row(
                "SELECT outcome FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(outcome, "completed");
    }

    #[test]
    fn mark_summary_read_marks_latest_and_earlier_unread_versions_once() {
        use crate::wire::{ActivityPhase, EventKind};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- v1")),
        )
        .unwrap();
        // Redo produces version 2 of the same round.
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-redo", "claude", Some(true)),
        )
        .unwrap();
        let job2 = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        crate::dispatch::update(
            &mut conn,
            &job2.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- v2")),
        )
        .unwrap();
        let round_id: String = conn
            .query_row(
                "SELECT DISTINCT round_id FROM round_summary WHERE channel_id='general'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // Unread round in another channel must stay untouched.
        conn.execute_batch(
            "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
             VALUES('dm-codex','other-round',1,'别的频道',0,'codex','msg-other',NULL,0,0);",
        )
        .unwrap();
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&conn, "general").unwrap(),
            1
        );
        let seq_before = seq(&conn).unwrap();
        let ev = execute(&mut conn, read_summary_cmd("general", &round_id, "read-1")).unwrap();
        assert!(matches!(ev.kind, EventKind::CollaborationChanged));
        assert_eq!(ev.channel_id.as_deref(), Some("general"));
        let rows: Vec<(i64, Option<i64>)> = conn
            .prepare(
                "SELECT version,read_at FROM round_summary
                 WHERE channel_id='general' AND round_id=? ORDER BY version",
            )
            .unwrap()
            .query_map([&round_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows.len(), 2);
        let read_at = rows[0].1.expect("v1 read_at");
        assert_eq!(rows[1].1, Some(read_at));
        assert!(read_at > 0);
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&conn, "general").unwrap(),
            0
        );
        let other: Option<i64> = conn
            .query_row(
                "SELECT read_at FROM round_summary WHERE channel_id='dm-codex' AND round_id='other-round'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(other.is_none());
        // Replaying the same request id returns the same event and changes nothing.
        let again = execute(&mut conn, read_summary_cmd("general", &round_id, "read-1")).unwrap();
        assert_eq!(again.seq, ev.seq);
        for (version, value) in &rows {
            let now_value: Option<i64> = conn
                .query_row(
                    "SELECT read_at FROM round_summary WHERE channel_id='general' AND round_id=? AND version=?",
                    params![round_id, version],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(now_value, *value);
        }
        // A fresh request id emits a new event but does not rewrite read_at.
        let fresh = execute(&mut conn, read_summary_cmd("general", &round_id, "read-2")).unwrap();
        assert!(fresh.seq > ev.seq);
        assert!(fresh.seq > seq_before);
        for (version, value) in &rows {
            let now_value: Option<i64> = conn
                .query_row(
                    "SELECT read_at FROM round_summary WHERE channel_id='general' AND round_id=? AND version=?",
                    params![round_id, version],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(now_value, *value);
        }
        // Unknown round id, or a round that belongs to another channel -> 404 MISSING.
        let err = execute(
            &mut conn,
            read_summary_cmd("general", "no-such-round", "read-3"),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Missing), "{err:?}");
        let err = execute(
            &mut conn,
            read_summary_cmd("general", "other-round", "read-4"),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Missing), "{err:?}");
        let other: Option<i64> = conn
            .query_row(
                "SELECT read_at FROM round_summary WHERE channel_id='dm-codex' AND round_id='other-round'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(other.is_none());
        let err = execute(&mut conn, read_summary_cmd("nope", &round_id, "read-5"))
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(err, Error::Missing), "{err:?}");
    }

    #[test]
    fn message_list_exposes_kind_for_trigger_and_summary_messages() {
        use crate::wire::ActivityPhase;
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["普通讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- ok")),
        )
        .unwrap();
        let page = messages(&conn, "general", None, 50).unwrap();
        let got: Vec<(Option<&str>, &str)> = page
            .items
            .iter()
            .map(|m| (m.kind.as_deref(), m.text.as_str()))
            .collect();
        assert_eq!(got[0], (None, "普通讨论"));
        assert_eq!(got[1].0, Some("summary_request"));
        assert_eq!(got[1].1, "请小克总结这一轮讨论");
        assert_eq!(got[2], (Some("summary"), "## 结论\n- ok"));
        assert_eq!(got.len(), 3);
    }

    #[test]
    fn removing_summarizing_partner_fails_active_summary_run_with_reason_and_unblocks_busy() {
        use crate::wire::{ActivityPhase, PatchTeam};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        assert_eq!(job.partner_id, "codex");
        assert!(matches!(
            crate::activity::lane(&conn, "general", "codex")
                .unwrap()
                .phase,
            ActivityPhase::Running
        ));

        // Removing codex from the team while he is summarizing now succeeds and
        // fails the in-flight summary instead of leaving an orphan or blocking forever.
        let removed = crate::teams::edit(
            &mut conn,
            crate::teams::Edit::Patch(
                "home".into(),
                PatchTeam {
                    request_id: "team-patch-1".into(),
                    name: None,
                    member_ids: Some(vec!["claude".into(), "gemini".into()]),
                    archived: None,
                },
            ),
        );
        assert!(removed.is_ok());
        assert_eq!(
            count(
                &conn,
                "SELECT count(*) FROM hidden_member WHERE team_id='home' AND partner_id='codex'"
            ),
            1
        );
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?", [&job.run_id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(status, "failed");
        let (outcome, reason): (String, String) = conn
            .query_row(
                "SELECT outcome,failure_reason FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(outcome, "failed");
        assert_eq!(reason, "partner_removed_from_team");
        // The lane must publish the same activity event interrupt uses
        // (phase=interrupted with this run id) so dispatch.mjs aborts the CLI.
        assert!(matches!(
            crate::activity::lane(&conn, "general", "codex")
                .unwrap()
                .phase,
            ActivityPhase::Interrupted
        ));
        // A late completed update from the dispatcher is rejected and writes nothing.
        let late = crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 不该写")),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(late, Error::Revision), "{late:?}");
        assert_eq!(
            count(&conn, "SELECT count(*) FROM message WHERE kind='summary'"),
            0
        );
        assert_eq!(count(&conn, "SELECT count(*) FROM round_summary"), 0);

        // The removed partner can no longer be picked; SUMMARY_BUSY is released for others.
        let err = execute(
            &mut conn,
            start_summary_cmd("general", "sum-x", "codex", None),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(err, Error::Invalid), "{err:?}");
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-2", "claude", None),
        )
        .unwrap();
        let job2 = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        assert_eq!(job2.partner_id, "claude");
        crate::dispatch::update(
            &mut conn,
            &job2.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 新总结")),
        )
        .unwrap();
        assert_eq!(
            count(
                &conn,
                "SELECT count(*) FROM round_summary WHERE body='## 结论\n- 新总结'"
            ),
            1
        );
        let (old_outcome, old_reason): (String, String) = conn
            .query_row(
                "SELECT outcome,failure_reason FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (old_outcome.as_str(), old_reason.as_str()),
            ("failed", "partner_removed_from_team")
        );
    }

    #[test]
    fn forgetting_summarizing_partner_fails_active_summary_run_with_reason_and_unblocks_busy() {
        use crate::wire::{ActivityPhase, ForgetPartner};
        let mut conn = summary_members();
        seed_messages(&conn, "general", &["第一句讨论", "第二句讨论"]);
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-1", "codex", None),
        )
        .unwrap();
        let job = crate::dispatch::claim(&mut conn).unwrap().unwrap();

        let forgotten = crate::forget::forget(
            &mut conn,
            "home",
            "codex",
            ForgetPartner {
                request_id: "forget-1".into(),
            },
        );
        assert!(forgotten.is_ok());
        let status: String = conn
            .query_row("SELECT status FROM run WHERE id=?", [&job.run_id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(status, "failed");
        let (outcome, reason): (String, String) = conn
            .query_row(
                "SELECT outcome,failure_reason FROM summary_job WHERE run_id=?",
                [&job.run_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (outcome.as_str(), reason.as_str()),
            ("failed", "partner_forgotten")
        );
        // The lane must publish the same activity event interrupt uses
        // (phase=interrupted with this run id) so dispatch.mjs aborts the CLI.
        assert!(matches!(
            crate::activity::lane(&conn, "general", "codex")
                .unwrap()
                .phase,
            ActivityPhase::Interrupted
        ));
        let late = crate::dispatch::update(
            &mut conn,
            &job.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 不该写")),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(matches!(late, Error::Revision), "{late:?}");
        assert_eq!(count(&conn, "SELECT count(*) FROM round_summary"), 0);

        // The memory was actually cleared, and SUMMARY_BUSY is released: summarizing
        // the same discussion again (even with the same partner) starts fresh.
        assert_eq!(
            count(
                &conn,
                "SELECT count(*) FROM memory_version WHERE team_id='home' AND partner_id='codex' AND forgotten_at>0"
            ),
            1
        );
        execute(
            &mut conn,
            start_summary_cmd("general", "sum-2", "codex", None),
        )
        .unwrap();
        let job2 = crate::dispatch::claim(&mut conn).unwrap().unwrap();
        assert_eq!(job2.partner_id, "codex");
        crate::dispatch::update(
            &mut conn,
            &job2.run_id,
            summary_update(ActivityPhase::Completed, Some("## 结论\n- 清空后重来")),
        )
        .unwrap();
        assert_eq!(
            count(
                &conn,
                "SELECT count(*) FROM round_summary WHERE body='## 结论\n- 清空后重来'"
            ),
            1
        );
    }
}
