//! Read-only queries for the collaboration tab: open questions, task board and submissions.
//! Board rows read task columns added by 013.sql and map legacy status strings on read.

use rusqlite::{Connection, Error, Result, Row, params};

/// Maps legacy Housemates status strings onto the board's three statuses. Old rows are
/// never rewritten; only the value returned to clients is normalised.
pub(crate) fn canonical_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "completed" | "complete" | "closed" | "resolved" => "completed",
        "in_progress" | "doing" | "running" | "claimed" | "active" => "in_progress",
        _ => "pending",
    }
}

/// Parses `task.blocked_by` (a JSON array of task ids); malformed legacy values read as empty.
pub(crate) fn parse_blocked_by(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

/// An open question of a channel.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRow {
    pub id: String,
    pub partner_id: String,
    pub body: String,
    /// S126: 2-6 option strings when the reply offered choices; omitted when absent or malformed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    /// S231: `task_change` for a task_change proposal card; omitted for normal questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// S231: the stored proposal payload for `kind == "task_change"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
}

/// A task of a channel with the partner claimed on the task's current version.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardRow {
    pub id: String,
    pub title: String,
    pub status: String,
    pub version: i64,
    pub device_id: String,
    pub partner_id: Option<String>,
    pub description: Option<String>,
    pub owner_id: Option<String>,
    pub blocked_by: Vec<String>,
    pub parent_id: Option<String>,
    pub has_children: bool,
    pub updated_at: i64,
}

/// A partner submission report (S129). Rows come from `submission_report`; `name` is the
/// deliverable title, `version` counts up per (channel, title) and `state` is one of
/// `submitted` / `accepted` / `returned`. Optional fields are omitted when absent.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionRow {
    pub id: String,
    pub name: String,
    pub version: i64,
    pub partner_id: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_at: Option<i64>,
}

fn check_limit(limit: i64) -> Result<()> {
    if (1..=100).contains(&limit) {
        Ok(())
    } else {
        Err(Error::InvalidParameterName("limit".into()))
    }
}

/// Open questions of a channel ordered by id. Answered and dismissed questions are excluded;
/// approvals live in their own table and are never returned here.
pub fn open_questions(conn: &Connection, channel_id: &str, limit: i64) -> Result<Vec<QuestionRow>> {
    check_limit(limit)?;
    let mut stmt = conn.prepare_cached(
        "SELECT id,partner_id,body,options,kind,payload FROM question
         WHERE channel_id=? AND state='open' ORDER BY id ASC LIMIT ?",
    )?;
    stmt.query_map(params![channel_id, limit], |r| {
        let raw_options: Option<String> = r.get(3)?;
        let raw_kind: Option<String> = r.get(4)?;
        let raw_payload: Option<String> = r.get(5)?;
        Ok(QuestionRow {
            id: r.get(0)?,
            partner_id: r.get(1)?,
            body: r.get(2)?,
            options: raw_options
                .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
                .filter(|v| !v.is_empty()),
            kind: raw_kind.filter(|k| !k.is_empty() && k != "question"),
            payload: raw_payload.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()),
        })
    })?
    .collect()
}

const BOARD_COLUMNS: &str = "t.id,t.title,t.status,t.version,t.device_id,c.partner_id,t.description,t.owner_id,t.blocked_by,t.updated_at,t.parent_id,
    EXISTS(SELECT 1 FROM task child WHERE child.channel_id=t.channel_id AND child.parent_id=t.id)";
const BOARD_FROM: &str = "FROM task t LEFT JOIN claim c ON c.task_id=t.id AND c.version=t.version";

fn board_row(r: &Row) -> Result<BoardRow> {
    let raw_status: String = r.get(2)?;
    let raw_blocked: String = r.get(8)?;
    Ok(BoardRow {
        id: r.get(0)?,
        title: r.get(1)?,
        status: canonical_status(&raw_status).to_string(),
        version: r.get(3)?,
        device_id: r.get(4)?,
        partner_id: r.get(5)?,
        description: r.get(6)?,
        owner_id: r.get(7)?,
        blocked_by: parse_blocked_by(&raw_blocked),
        parent_id: r.get(10)?,
        has_children: r.get(11)?,
        updated_at: r.get(9)?,
    })
}

/// Tasks in persisted board order. Only a claim whose task id and version both match the
/// task's current version counts; otherwise `partner_id` is None.
pub fn board(conn: &Connection, channel_id: &str, limit: i64) -> Result<Vec<BoardRow>> {
    check_limit(limit)?;
    let sql = format!(
        "SELECT {BOARD_COLUMNS} {BOARD_FROM} WHERE t.channel_id=? ORDER BY t.position,t.created_at,t.id LIMIT ?"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    stmt.query_map(params![channel_id, limit], board_row)?
        .collect()
}

/// Same as `board` but only tasks whose ordering tuple sorts after `after` (exclusive), for cursor paging.
pub fn board_after(
    conn: &Connection,
    channel_id: &str,
    after: &str,
    limit: i64,
) -> Result<Vec<BoardRow>> {
    check_limit(limit)?;
    let sql = format!(
        "SELECT {BOARD_COLUMNS} {BOARD_FROM} WHERE t.channel_id=?1
         AND (t.position,t.created_at,t.id) > (SELECT position,created_at,id FROM task WHERE channel_id=?1 AND id=?2)
         ORDER BY t.position,t.created_at,t.id LIMIT ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    stmt.query_map(params![channel_id, after, limit], board_row)?
        .collect()
}

/// A round summary column. Only rows with a linked summary message (`message_id IS NOT NULL`)
/// are ever returned; legacy/orphan rows stay hidden.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryRow {
    pub round_id: String,
    pub version: i64,
    pub body: String,
    pub message_id: Option<String>,
    pub author_partner_id: Option<String>,
    pub created_at: i64,
    pub read_at: Option<i64>,
    pub range_start_seq: i64,
    pub range_end_seq: i64,
    /// S159: model id recorded on the summary message's `avatar` when the responder
    /// (author_partner_id IS NULL) wrote it; None for partner-written summaries.
    pub responder: Option<String>,
    /// SQLite rowid; never serialized. It is the cursor behind `nextSummary` / `beforeSummary`.
    #[serde(skip)]
    pub rowid: i64,
}

fn summary_row(r: &Row) -> Result<SummaryRow> {
    Ok(SummaryRow {
        round_id: r.get(0)?,
        version: r.get(1)?,
        body: r.get(2)?,
        message_id: r.get(3)?,
        author_partner_id: r.get(4)?,
        created_at: r.get(5)?,
        read_at: r.get(6)?,
        range_start_seq: r.get(7)?,
        range_end_seq: r.get(8)?,
        responder: r.get(9)?,
        rowid: r.get(10)?,
    })
}

/// How many summary rows a Collaboration panel shows. `unread_summaries` counts
/// within this same window so the unread badge always matches the visible list.
pub const SUMMARY_PAGE: i64 = 100;

/// Latest version of every round of a channel, newest first, up to `limit`.
pub fn summaries(conn: &Connection, channel_id: &str, limit: i64) -> Result<Vec<SummaryRow>> {
    summary_page(conn, channel_id, None, limit, false)
}

/// Same as `summaries`, but only rows whose rowid is below `before` (exclusive): one page of
/// older rounds, used by the Collaboration panel's `beforeSummary` cursor.
pub fn summaries_before(
    conn: &Connection,
    channel_id: &str,
    before: i64,
    limit: i64,
) -> Result<Vec<SummaryRow>> {
    summary_page(conn, channel_id, Some(before), limit, false)
}

/// Apply the unread condition to the newest revision before limiting the page.
pub(crate) fn unread_summary_page(
    conn: &Connection,
    channel_id: &str,
    limit: i64,
) -> Result<Vec<SummaryRow>> {
    summary_page(conn, channel_id, None, limit, true)
}

fn summary_page(
    conn: &Connection,
    channel_id: &str,
    before: Option<i64>,
    limit: i64,
    only_unread: bool,
) -> Result<Vec<SummaryRow>> {
    check_limit(limit)?;
    let mut stmt = conn.prepare_cached(
        "SELECT r.round_id,r.version,r.body,r.message_id,r.author_partner_id,r.created_at,r.read_at,r.range_start_seq,r.range_end_seq,
                CASE WHEN r.author_partner_id IS NULL THEN (SELECT m.avatar FROM message m WHERE m.id=r.message_id) ELSE NULL END,
                r.rowid
         FROM round_summary r
         WHERE r.channel_id=?1 AND r.message_id IS NOT NULL
           AND r.version=(SELECT MAX(version) FROM round_summary r2 WHERE r2.channel_id=r.channel_id AND r2.round_id=r.round_id)
           AND (?2 IS NULL OR r.rowid<?2) AND (NOT ?4 OR r.read_at IS NULL)
         ORDER BY r.rowid DESC LIMIT ?3",
    )?;
    stmt.query_map(params![channel_id, before, limit, only_unread], summary_row)?
        .collect()
}

/// Number of unread summaries (latest version of each round, orphan rows excluded)
/// within the same newest `SUMMARY_PAGE` rows that `summaries(conn, channel, SUMMARY_PAGE)`
/// returns. Older rounds beyond that window never inflate the unread badge.
pub fn unread_summaries(conn: &Connection, channel_id: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM (
            SELECT r.read_at FROM round_summary r
            WHERE r.channel_id=? AND r.message_id IS NOT NULL
              AND r.version=(SELECT MAX(version) FROM round_summary r2 WHERE r2.channel_id=r.channel_id AND r2.round_id=r.round_id)
            ORDER BY r.rowid DESC LIMIT ?
         ) WHERE read_at IS NULL",
        params![channel_id, SUMMARY_PAGE],
        |r| r.get(0),
    )?)
}

/// Submissions of a channel ordered by created time descending, then submission id ascending.
/// Only the text the partner wrote in the reply is stored/returned (files are path strings as
/// typed, never read from disk).
pub fn submissions(conn: &Connection, channel_id: &str, limit: i64) -> Result<Vec<SubmissionRow>> {
    check_limit(limit)?;
    let mut stmt = conn.prepare_cached(
        "SELECT id,title,version,partner_id,created_at,summary,commit_ref,files_json,state,task_id,review_note,reviewed_at
         FROM submission_report WHERE channel_id=? ORDER BY created_at DESC, id ASC LIMIT ?",
    )?;
    stmt.query_map(params![channel_id, limit], |r| {
        let files = r
            .get::<_, Option<String>>(7)?
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .filter(|files| !files.is_empty());
        Ok(SubmissionRow {
            id: r.get(0)?,
            name: r.get(1)?,
            version: r.get(2)?,
            partner_id: r.get(3)?,
            created_at: r.get(4)?,
            summary: r.get(5)?,
            commit: r.get(6)?,
            files,
            state: r.get(8)?,
            task_id: r.get(9)?,
            review_note: r.get(10)?,
            reviewed_at: r.get(11)?,
        })
    })?
    .collect()
}
