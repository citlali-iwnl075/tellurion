//! One team's inbox projection and scoped decisions. Never returns approval arguments,
//! imported interactive cards, task-change payloads or operational logs.
use super::*;
use crate::collaboration_reads;

const QUESTIONS: usize = 24;
const SUMMARIES: usize = 12;

#[derive(Serialize)]
pub(crate) struct Batch {
    #[serde(skip)]
    room: String,
    items: Vec<Card>,
    partial: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    #[serde(skip)]
    source: Origin,
    id: String,
    version: String,
    kind: &'static str,
    name: Option<String>,
    body: Option<String>,
    options: Option<Vec<String>>,
    can_answer: bool,
}

enum Origin {
    Question(String),
    Summary(String, i64),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reference {
    pub(super) room: String,
    pub(super) id: String,
}

pub(super) fn validate(cmd: &Command) -> Result<bool> {
    let handling = matches!(
        cmd.action.as_str(),
        "answer" | "dismiss" | "ackNote" | "readSummary"
    );
    let Some(card) = &cmd.card else {
        return if handling {
            Err(Error::Invalid)
        } else {
            Ok(false)
        };
    };
    if !handling
        || !is_lower_hex(&card.id, 32)
        || !is_lower_hex(&card.room, 12)
        || cmd.channel_id.is_empty()
        || !cmd.partner_id.is_empty()
        || !cmd.run_id.is_empty()
        || cmd.recipient_ids.is_some()
        || cmd.dispatch.is_some()
        || cmd.approval.is_some()
        || cmd.upload.is_some()
        || if cmd.action == "answer" {
            cmd.text.trim().is_empty()
        } else {
            !cmd.text.is_empty()
        }
    {
        return Err(Error::Invalid);
    }
    Ok(true)
}

// Re-read under the write transaction. An archive, roster change, new revision,
// desktop decision or replacement team invalidates the old snapshot.
pub(super) fn apply_tx(
    tx: &rusqlite::Transaction<'_>,
    cmd: &Command,
    receipt: (&str, &[u8]),
) -> Result<()> {
    let target = cmd.card.as_ref().ok_or(Error::Invalid)?;
    let channel = &cmd.channel_id;
    let batch = snapshot(tx, channel)?;
    if batch.room != target.room {
        return Err(Error::Revision);
    }
    let card = batch
        .items
        .into_iter()
        .find(|c| c.id == target.id && c.version == cmd.version && c.body.is_some())
        .ok_or(Error::Revision)?;
    let now = dispatch::now(tx)?;
    match (card.source, card.kind, cmd.action.as_str()) {
        (Origin::Summary(round, v), "summary", "readSummary") => {
            commands::mark_summary_version_read_tx(
                tx,
                channel,
                &round,
                v,
                now,
                receipt,
                &cmd.device_id,
            )?;
        }
        (Origin::Question(id), "notice", "ackNote")
        | (Origin::Question(id), "question", "dismiss" | "answer") => {
            let reply = (cmd.action == "answer").then_some(cmd.text.as_str());
            if reply.is_some() && !card.can_answer {
                return Err(Error::Revision);
            }
            let state = if reply.is_some() {
                "answered"
            } else {
                "dismissed"
            };
            crate::collaboration::resolve_question_tx(
                tx,
                &id,
                channel,
                state,
                reply,
                now,
                &cmd.device_id,
            )?;
            commands::Change::Collaboration(channel, &id).append_from(
                tx,
                now,
                Some(receipt),
                &cmd.device_id,
            )?;
        }
        _ => return Err(Error::Revision),
    }
    Ok(())
}

fn digest<T: Serialize>(purpose: &str, data: &T) -> Result<String> {
    Ok(hex_encode(&teams::fingerprint(purpose, data)?))
}

fn snapshot(db: &Connection, channel: &str) -> Result<Batch> {
    let directory = roster(db, Some(channel))?;
    let generation: Option<i64> = db.query_row(
        "SELECT (SELECT MAX(revision) FROM team_delete_receipt WHERE team_id=c.team_id)
         FROM live_channel c WHERE c.id=? AND c.kind='team'",
        [channel],
        |r| r.get(0),
    )?;
    let scope = (channel, generation, &directory.version);
    let author = |id: &str| {
        directory
            .members
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.name.clone())
    };
    let mut items = Vec::new();
    let mut stmt=db.prepare_cached(
        "SELECT q.id,q.partner_id,q.kind,q.body,q.options,q.source_message_id,q.payload,
         (q.source_message_id IS NULL OR EXISTS (SELECT 1 FROM message m WHERE m.id=q.source_message_id AND m.channel_id=q.channel_id))
         FROM question q WHERE q.channel_id=? AND q.state='open' ORDER BY q.id LIMIT ?")?;
    let mut rows = stmt.query(params![channel, (QUESTIONS + 1) as i64])?;
    let mut partial = false;
    while let Some(row) = rows.next()? {
        if items.len() == QUESTIONS {
            partial = true;
            break;
        }
        let key: String = row.get(0)?;
        let partner: String = row.get(1)?;
        let raw_kind: String = row.get(2)?;
        let text: String = row.get(3)?;
        let raw_options: Option<String> = row.get(4)?;
        let source: Option<String> = row.get(5)?;
        let payload: Option<String> = row.get(6)?;
        let visible_source: bool = row.get(7)?;
        let name = author(&partner);
        let kind = match raw_kind.as_str() {
            "question" if visible_source && payload.is_none() => "question",
            "duty_note" if payload.is_none() => "notice",
            "task_change" => "proposal",
            _ => "unsupported",
        };
        let options = raw_options
            .as_deref()
            .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
            .filter(|v| {
                (2..=6).contains(&v.len())
                    && v.iter()
                        .all(|s| !s.trim().is_empty() && s.chars().count() <= 96)
            });
        let complete = kind != "unsupported"
            && !text.trim().is_empty()
            && text.chars().count() <= 1200
            && (raw_options.is_none() || options.is_some());
        items.push(Card {
            source: Origin::Question(key.clone()),
            id: digest("phone-question-key", &(channel, generation, &key))?,
            version: digest(
                "phone-question-v1",
                &(
                    scope,
                    &key,
                    &raw_kind,
                    &partner,
                    &text,
                    &raw_options,
                    &source,
                    &payload,
                    visible_source,
                ),
            )?,
            kind,
            can_answer: complete && kind == "question" && name.is_some(),
            name,
            body: complete.then_some(text),
            options: if complete { options } else { None },
        });
    }
    // Same newest-version rule as the desktop. Do not mark anything read.
    let summaries = collaboration_reads::unread_summary_page(db, channel, (SUMMARIES + 1) as i64)?;
    for (i, s) in summaries.into_iter().enumerate() {
        if i >= SUMMARIES {
            partial = true;
            break;
        }
        let key = (&s.round_id, s.version);
        let name = s.author_partner_id.as_deref().and_then(author);
        let complete = !s.body.trim().is_empty() && s.body.chars().count() <= 1200;
        items.push(Card {
            source: Origin::Summary(s.round_id.clone(), s.version),
            id: digest("phone-summary-key", &(channel, generation, key))?,
            version: digest(
                "phone-summary-v1",
                &(
                    scope,
                    key,
                    &s.message_id,
                    &s.body,
                    &s.author_partner_id,
                    s.created_at,
                    s.rowid,
                ),
            )?,
            kind: "summary",
            name,
            body: complete.then_some(s.body),
            options: None,
            can_answer: false,
        });
    }
    let suffix = generation.map(|rev| format!("\0{rev}")).unwrap_or_default();
    let room = hex_encode(&Sha256::digest(
        format!("tellurion-room\0{channel}{suffix}").as_bytes(),
    ))[..24]
        .to_owned();
    Ok(Batch {
        room,
        items,
        partial,
    })
}

pub(crate) async fn read(
    State(app): State<App>,
    Path(channel): Path<String>,
) -> Result<Json<Batch>> {
    app.db
        .call(move |db| snapshot(db, &channel).map(Json))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        for (i, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if i == 0 {
                db.execute_batch(include_str!("../../migrations/demo.sql"))
                    .unwrap();
            }
        }
        db.execute_batch("INSERT INTO question(id,channel_id,partner_id,body,state,kind,options) VALUES
            ('q','general','codex','choose','open','question','[\"A\",\"B\"]'),
            ('n','general','codex','report','open','duty_note',NULL),
            ('p','general','codex','change','open','task_change',NULL),
            ('u','general','codex','must not pass','open','other',NULL),
            ('x','general','codex','hidden','dismissed','question',NULL);
            INSERT INTO round_summary(channel_id,round_id,version,body,created_at,message_id,range_start_seq,range_end_seq)
            VALUES('general','round',1,'old',1,'a',1,1),('general','round',2,'current',2,'b',1,1);").unwrap();
        db
    }
    #[test]
    fn reads_are_scoped_and_pure() {
        let db = fixture();
        let changes = db.total_changes();
        let a = snapshot(&db, "general").unwrap();
        let b = snapshot(&db, "general").unwrap();
        assert_eq!(changes, db.total_changes());
        assert_eq!(a.items.len(), 5);
        assert_eq!(a.items[0].version, b.items[0].version);
        let q = a.items.iter().find(|c| c.kind == "question").unwrap();
        assert_eq!(q.options.as_ref().unwrap(), &["A", "B"]);
        assert!(q.can_answer && !a.partial);
        assert!(a.items.iter().any(|c| c.kind == "notice"));
        assert!(
            a.items
                .iter()
                .any(|c| c.kind == "proposal" && !c.can_answer)
        );
        assert!(
            a.items
                .iter()
                .any(|c| c.kind == "unsupported" && c.body.is_none())
        );
        assert_eq!(a.items.last().unwrap().body.as_deref(), Some("current"));
        assert!(snapshot(&db, "missing").is_err());
        db.execute("UPDATE question SET body='updated' WHERE id='q'", [])
            .unwrap();
        assert_ne!(
            q.version,
            snapshot(&db, "general")
                .unwrap()
                .items
                .into_iter()
                .find(|c| c.kind == "question")
                .unwrap()
                .version
        );
    }
    #[test]
    fn read_summaries_do_not_hide_unseen_rounds() {
        let db = fixture();
        for i in 0..105 {
            db.execute("INSERT INTO round_summary(channel_id,round_id,version,body,created_at,message_id,range_start_seq,range_end_seq,read_at)
            VALUES('general',?,1,'read',4,?,1,1,8)",params![format!("r{i}"),format!("m{i}")]).unwrap();
        }
        let batch = snapshot(&db, "general").unwrap();
        assert_eq!(batch.items.last().unwrap().body.as_deref(), Some("current"));
        db.execute("UPDATE round_summary SET read_at=8 WHERE version=2", [])
            .unwrap();
        assert!(
            !snapshot(&db, "general")
                .unwrap()
                .items
                .iter()
                .any(|c| c.kind == "summary")
        );
    }
    #[test]
    fn signals_more_without_exposing_malformed_or_oversized_data() {
        let db = fixture();
        db.execute("UPDATE question SET options='not-json' WHERE id='q'", [])
            .unwrap();
        let a = snapshot(&db, "general").unwrap();
        let q = a.items.iter().find(|c| c.kind == "question").unwrap();
        assert!(q.body.is_none() && !q.can_answer);
        for i in 0..30 {
            db.execute("INSERT INTO question(id,channel_id,partner_id,body,state) VALUES(?,'general','codex',?,'open')",
                params![format!("a{i}"),"长".repeat(1201)]).unwrap();
        }
        let b = snapshot(&db, "general").unwrap();
        assert!(b.partial && b.items[0].body.is_none());
        assert_eq!(b.items.len(), QUESTIONS + 1);
    }
}
