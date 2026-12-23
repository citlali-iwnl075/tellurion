//! Explicit addresses in completed team replies. Never scan the chat history or a partial.
use super::{Member, SendOutcome, Target, deliver, insert_system_notice_tx};
use crate::Result;
use rusqlite::Transaction;
use std::collections::HashSet;

pub(crate) fn on_reply_mentions(
    tx: &Transaction<'_>,
    run_id: &str,
    channel_id: &str,
    partner_id: &str,
    reply_id: &str,
    text: &str,
    now: i64,
) -> Result<()> {
    if !text
        .lines()
        .any(|line| line.trim_start().starts_with(['@', '＠']))
    {
        return Ok(());
    }
    // A report, desktop task, cross-team wake, scheduled job, etc. cannot start a new
    // conversation via quoted text. The worker's permission is necessary, not sufficient.
    let eligible: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM run r JOIN message m ON m.id=r.message_id
         LEFT JOIN peer_dispatch d ON d.run_id=r.id
         WHERE r.id=?1 AND r.kind='reply' AND m.request_id NOT GLOB 'desktopTask_*'
         AND ((m.kind='text' AND m.author_id='owner') OR d.kind='dispatch'))",
        [run_id],
        |row| row.get(0),
    )?;
    if !eligible {
        return Ok(());
    }
    if text.trim().chars().count() > super::MESSAGE_MAX_CHARS {
        insert_system_notice_tx(
            tx,
            channel_id,
            "回复超过派工字数限制，请另发一条简短的派工消息。",
            None,
            None,
            now,
        )?;
        return Ok(());
    }
    let outcome = deliver(
        tx,
        run_id,
        channel_id,
        partner_id,
        text,
        Target::Mentions { reply_id },
        now,
    )?;
    if let SendOutcome::Refused {
        code: "RUN_LIMIT" | "RATE_LIMIT" | "DEPTH_LIMIT",
        ..
    } = outcome
    {
        insert_system_notice_tx(
            tx,
            channel_id,
            "已达到派工限制，这条回复没有再通知其他伙伴。",
            None,
            None,
            now,
        )?;
    }
    Ok(())
}

// Match the composer's full/half-width marks and longest complete, unambiguous names.
// Only a line's address prefix is actionable. A mention in prose, a quote, an example
// in a fenced/indented code block or an e-mail address must never initiate paid work.
fn addressed(text: &str, members: &[Member]) -> Vec<Member> {
    let mut selected: Vec<Member> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for line in text.lines() {
        let trimmed = line.trim_start();
        if let Some((mark, size)) = fence {
            let n = trimmed.chars().take_while(|&c| c == mark).count();
            if n >= size && trimmed[n..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if let Some(mark @ ('`' | '~')) = trimmed.chars().next() {
            let size = trimmed.chars().take_while(|&c| c == mark).count();
            if size >= 3 {
                fence = Some((mark, size));
                continue;
            }
        }
        if !trimmed.starts_with(['@', '＠']) || line.starts_with("    ") || line.starts_with('\t')
        {
            continue;
        }
        let lower = trimmed.to_lowercase();
        let mut rest = lower.as_str();
        while let Some(after) = rest.strip_prefix(['@', '＠']) {
            let Some(key) = members
                .iter()
                .flat_map(|m| &m.keys)
                .filter(|key| {
                    after.strip_prefix(key.as_str()).is_some_and(|tail| {
                        tail.is_empty()
                            || tail.starts_with(char::is_whitespace)
                            || tail.starts_with([
                                ',', '，', '、', ':', '：', ';', '；', '。', '!', '！', '?', '？',
                            ])
                            || tail
                                .strip_prefix('.')
                                .is_some_and(|s| s.is_empty() || s.starts_with(char::is_whitespace))
                    })
                })
                .max_by_key(|key| key.len())
            else {
                break;
            };
            if matches!(
                key.as_str(),
                "auto" | "all" | "everyone" | "全体" | "全體" | "所有人"
            ) {
                break;
            }
            let mut hits = members.iter().filter(|m| m.keys.contains(key));
            if let (Some(member), None) = (hits.next(), hits.next()) {
                if !selected.iter().any(|m| m.id == member.id) {
                    selected.push(member.clone());
                }
            }
            rest = after[key.len()..]
                .trim_start_matches(|c: char| c.is_whitespace() || ",，、:：;；".contains(c));
        }
    }
    selected
}

pub(super) fn recipients(
    tx: &Transaction<'_>,
    run_id: &str,
    sender: &str,
    text: &str,
    members: &[Member],
    waiting: &HashSet<String>,
) -> Result<Vec<Member>> {
    // The requester is already receiving the built-in automatic report. An explicit
    // send_message (including "auto" or "all") also takes precedence for that recipient.
    let mut sent = tx.prepare(
        "SELECT DISTINCT d.to_partner_id FROM peer_send s
         JOIN peer_dispatch d ON d.message_id=s.message_id
         WHERE s.run_id=? AND d.kind='dispatch'",
    )?;
    let sent = sent
        .query_map([run_id], |r| r.get(0))?
        .collect::<rusqlite::Result<HashSet<String>>>()?;
    Ok(addressed(text, members)
        .into_iter()
        .filter(|m| m.id != sender && !waiting.contains(&m.id) && !sent.contains(&m.id))
        .collect())
}
