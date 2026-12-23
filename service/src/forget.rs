//! S6: clear one team member's conversation memory.
//!
//! History queries only include exchanges whose original question is strictly
//! newer than the per-channel cutoff recorded here. Old messages remain stored
//! and pagable; a system message announces the clear in the team channel.
use crate::{
    Error, Result,
    commands::Change,
    dispatch::now,
    teams::{fingerprint, previous},
    wire::*,
};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Digest<'a> {
    operation: &'static str,
    team_id: &'a str,
    partner_id: &'a str,
}

pub fn forget(
    db: &mut Connection,
    team: &str,
    partner: &str,
    cmd: ForgetPartner,
) -> Result<ForgottenPartner> {
    let key = cmd.request_id;
    let digest = fingerprint(
        &key,
        &Digest {
            operation: "forgetPartner",
            team_id: team,
            partner_id: partner,
        },
    )?;
    let tx = db.transaction()?;
    // Replay a successful receipt before checking membership or busy state.
    if previous(&tx, &key, &digest)?.is_some() {
        let body: String = tx.query_row(
            "SELECT body FROM forget_receipt WHERE request_id=?",
            [&key],
            |r| r.get(0),
        )?;
        return serde_json::from_str(&body).map_err(|_| Error::Storage);
    }
    let name: String = tx
        .query_row(
            "SELECT p.name FROM active_member a JOIN partner p ON p.id=a.partner_id
             WHERE a.team_id=? AND a.partner_id=?",
            params![team, partner],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    let busy: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM run r JOIN message m ON m.id=r.message_id
         JOIN channel c ON c.id=m.channel_id
         WHERE c.team_id=? AND r.partner_id=? AND r.status IN ('queued','running')
           AND NOT EXISTS(SELECT 1 FROM summary_job j WHERE j.run_id=r.id))",
        params![team, partner],
        |r| r.get(0),
    )?;
    if busy {
        return Err(Error::Revision);
    }
    // S97: an active summary run no longer blocks forgetting; fail it with a clear
    // reason (run failed, summary_job outcome='failed', failure_reason='partner_forgotten').
    crate::dispatch::fail_summary_runs_for_partner(&tx, Some(team), partner, "partner_forgotten")?;
    let now = now(&tx)?;
    let version: i64 = tx
        .query_row(
            "SELECT version FROM memory_version WHERE team_id=? AND partner_id=?",
            params![team, partner],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0)
        + 1;
    let team_channel: String = tx
        .query_row(
            "SELECT id FROM channel WHERE team_id=? AND kind='team' ORDER BY rowid LIMIT 1",
            [team],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    tx.execute(
        "INSERT INTO memory_version(team_id,partner_id,version,forgotten_at) VALUES(?,?,?,?)
         ON CONFLICT(team_id,partner_id) DO UPDATE
         SET version=excluded.version, forgotten_at=excluded.forgotten_at",
        params![team, partner, version, now],
    )?;
    // Only direct threads have a uniqueness constraint. Mark all team
    // channels before the single announcement advances the primary one.
    tx.execute(
        "INSERT INTO memory_cutoff(channel_id,partner_id,channel_seq)
         SELECT id,?2,channel_seq FROM channel
         WHERE team_id=?1 AND (kind='team' OR partner_id=?2)
         ON CONFLICT(channel_id,partner_id) DO UPDATE SET channel_seq=excluded.channel_seq",
        params![team, partner],
    )?;
    let receipt = ForgottenPartner {
        team_id: team.to_owned(),
        partner_id: partner.to_owned(),
        forgotten_at: now,
        version,
    };
    let body = serde_json::to_string(&receipt).map_err(|_| Error::Storage)?;
    Change::MemoryCleared(team, partner, version).append(&tx, now, Some((&key, &digest[..])))?;
    tx.execute(
        "INSERT INTO forget_receipt(request_id,body) VALUES(?,?)",
        params![key, body],
    )?;
    // A system message in the team channel: independent message id, no
    // recipient/run rows, no draft change and no event request id reuse.
    let message_id = Uuid::new_v4().to_string();
    let text = format!("{name}的记忆已清空");
    Change::Message(&team_channel, &message_id).append(&tx, now, None)?;
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
         SELECT ?1,c.id,c.channel_seq,?1,'system','system',?5,'desktop',?2,?3
         FROM channel c WHERE c.id=?4",
        params![message_id, text, now, team_channel, partner],
    )?;
    tx.commit()?;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn memory() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
             ('p1','desktop','openai','Codex','openai'),
             ('p2','desktop','anthropic','Claude','anthropic'),
             ('outsider','desktop','google','Gemini','google');
             INSERT INTO team(id,device_id,name) VALUES('t1','desktop','Team One');
             INSERT INTO membership(team_id,partner_id) VALUES('t1','p1'),('t1','p2');
             INSERT INTO channel(id,team_id,partner_id,name,kind,channel_seq) VALUES
             ('g1','t1',NULL,'General','team',2),
             ('d1','t1','p1','Codex','direct',1),
             ('d2','t1','p2','Claude','direct',0);",
        )
        .unwrap();
        db
    }

    fn cmd(id: &str) -> ForgetPartner {
        ForgetPartner {
            request_id: id.to_owned(),
        }
    }

    fn seq(db: &Connection) -> i64 {
        crate::db::seq(db).unwrap()
    }

    #[test]
    fn clears_member_with_system_message_and_replay() {
        let mut db = memory();
        db.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m1','g1',1,'q1','owner','You','owner','desktop','old question',1);
             INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m2','d1',1,'q2','owner','You','owner','desktop','direct question',1);
             INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m3','g1',2,'q3','owner','You','owner','desktop','other member',2);
             INSERT INTO recipient VALUES('m1','p1'),('m1','p2'),('m2','p1'),('m3','p1');
             INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES
             ('r1','m1','p1','desktop','completed'),
             ('r2','m2','p1','desktop','completed'),
             ('r3','m3','p1','desktop','completed');",
        )
        .unwrap();
        let first = forget(&mut db, "t1", "p1", cmd("f1")).unwrap();
        assert_eq!(first.team_id, "t1");
        assert_eq!(first.partner_id, "p1");
        assert_eq!(first.version, 1);
        assert!(first.forgotten_at > 0);
        // Both team and direct channel cutoffs are the pre-clear sequence.
        let cutoffs: Vec<(String, i64)> = db
            .prepare("SELECT channel_id,channel_seq FROM memory_cutoff WHERE partner_id='p1' ORDER BY channel_id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(cutoffs, vec![("d1".to_owned(), 1), ("g1".to_owned(), 2)]);
        // Events: memoryCleared then the team channel system message.
        let (kind, ch, entity, p, ver, req): (
            String,
            Option<String>,
            String,
            Option<String>,
            i64,
            Option<String>,
        ) = db
            .query_row(
                "SELECT kind,channel_id,entity_id,partner_id,version,request_id FROM event
                 WHERE kind='memoryCleared'",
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
        assert_eq!(kind, "memoryCleared");
        assert_eq!(ch, None);
        assert_eq!(entity, "t1");
        assert_eq!(p.as_deref(), Some("p1"));
        assert_eq!(ver, 1);
        assert_eq!(req.as_deref(), Some("f1"));
        let (text, author, avatar, msg_id, msg_seq): (String, String, String, String, i64) = db
            .query_row(
                "SELECT text,author_id,avatar,id,channel_seq FROM message WHERE author_id='system'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(text, "Codex的记忆已清空");
        assert_eq!(author, "system");
        assert_eq!(avatar, "p1");
        assert_ne!(msg_id, "f1");
        assert_eq!(msg_seq, 3);
        let sys_events: i64 = db
            .query_row(
                "SELECT count(*) FROM event WHERE kind='messageCreated' AND entity_id=?",
                [&msg_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sys_events, 1);
        // No extra recipients or runs were created.
        let runs: i64 = db
            .query_row("SELECT count(*) FROM run", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs, 3);
        let recipients: i64 = db
            .query_row("SELECT count(*) FROM recipient", [], |r| r.get(0))
            .unwrap();
        assert_eq!(recipients, 4);
        // Replay returns the same receipt without consuming anything.
        let before = seq(&db);
        let replay = forget(&mut db, "t1", "p1", cmd("f1")).unwrap();
        assert_eq!(replay.version, first.version);
        assert_eq!(replay.forgotten_at, first.forgotten_at);
        assert_eq!(seq(&db), before);
        // Same key for another target is rejected.
        assert!(matches!(
            forget(&mut db, "t1", "p2", cmd("f1")),
            Err(Error::KeyReuse)
        ));
        // Non-member is missing and does not advance version or event seq.
        assert!(matches!(
            forget(&mut db, "t1", "outsider", cmd("f2")),
            Err(Error::Missing)
        ));
        assert_eq!(seq(&db), before);
        // Busy in the team channel or direct channel refuses with Revision and
        // leaves everything unchanged.
        db.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m4','d1',2,'q4','owner','You','owner','desktop','busy',3);
             UPDATE channel SET channel_seq=2 WHERE id='d1';
             INSERT INTO recipient VALUES('m4','p1');
             INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('r4','m4','p1','desktop','queued');",
        )
        .unwrap();
        assert!(matches!(
            forget(&mut db, "t1", "p1", cmd("f3")),
            Err(Error::Revision)
        ));
        assert_eq!(seq(&db), before);
        let version: i64 = db
            .query_row(
                "SELECT version FROM memory_version WHERE team_id='t1' AND partner_id='p1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(version, 1);
        // After it finishes, a second clear increments the version.
        db.execute_batch("UPDATE run SET status='completed' WHERE id='r4';")
            .unwrap();
        let second = forget(&mut db, "t1", "p1", cmd("f4")).unwrap();
        assert_eq!(second.version, 2);
        assert!(second.forgotten_at >= first.forgotten_at);
        let direct_cutoff: i64 = db
            .query_row(
                "SELECT channel_seq FROM memory_cutoff WHERE channel_id='d1' AND partner_id='p1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(direct_cutoff, 2);
        // Other member is independent.
        let other = forget(&mut db, "t1", "p2", cmd("f5")).unwrap();
        assert_eq!(other.partner_id, "p2");
        assert_eq!(other.version, 1);
        // The replay still succeeds even after the member is hidden (removed).
        db.execute_batch("INSERT INTO hidden_member(team_id,partner_id) VALUES('t1','p1');")
            .unwrap();
        assert!(matches!(
            forget(&mut db, "t1", "p1", cmd("f6")),
            Err(Error::Missing)
        ));
        let replay = forget(&mut db, "t1", "p1", cmd("f1")).unwrap();
        assert_eq!(replay.version, 1);
    }

    #[test]
    fn announcement_failure_rolls_back_every_channel_and_allows_retry() {
        let mut db = memory();
        db.execute_batch(
            "INSERT INTO channel(id,team_id,name,kind,channel_seq)
             VALUES('g2','t1','Other','team',9);
             CREATE TRIGGER reject_notice BEFORE INSERT ON message
             WHEN NEW.author_id='system' BEGIN SELECT RAISE(ABORT,'stop'); END;",
        )
        .unwrap();
        assert!(matches!(
            forget(&mut db, "t1", "p1", cmd("retry")),
            Err(Error::Storage)
        ));
        assert_eq!(seq(&db), 0);
        assert!(
            !db.prepare(
                "SELECT 1 FROM memory_version UNION ALL SELECT 1 FROM memory_cutoff
                              UNION ALL SELECT 1 FROM forget_receipt"
            )
            .unwrap()
            .exists([])
            .unwrap()
        );
        db.execute_batch("DROP TRIGGER reject_notice").unwrap();
        assert_eq!(
            forget(&mut db, "t1", "p1", cmd("retry")).unwrap().version,
            1
        );
        assert_eq!(seq(&db), 2);
        let marked: i64 = db
            .query_row(
                "SELECT count(*) FROM memory_cutoff WHERE partner_id='p1'
             AND ((channel_id='g1' AND channel_seq=2) OR (channel_id='g2' AND channel_seq=9)
             OR (channel_id='d1' AND channel_seq=1))",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(marked, 3);
        assert!(
            !db.prepare("SELECT 1 FROM memory_cutoff WHERE channel_id='d2'")
                .unwrap()
                .exists([])
                .unwrap()
        );
    }

    #[test]
    fn cutoff_filters_history_but_keeps_old_messages() {
        let mut db = memory();
        db.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m1','g1',1,'q1','owner','You','owner','desktop','old question',1);
             INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('a1','g1',2,'a1','p1','Codex','openai','desktop','old answer',2);
             INSERT INTO recipient VALUES('m1','p1');
             INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('r1','m1','p1','desktop','completed');
             INSERT INTO run_result(run_id,reply_id,model,billing,completed_at,started_at,provider,endpoint_version)
             VALUES('r1','a1','m','api',2,1,'openai',1);",
        )
        .unwrap();
        let _ = forget(&mut db, "t1", "p1", cmd("f1")).unwrap();
        let visible: i64 = db
            .query_row(
                "SELECT count(*) FROM message WHERE channel_id='g1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // Old question, old answer and the new system message remain readable.
        assert_eq!(visible, 3);
        let cutoff: i64 = db
            .query_row(
                "SELECT channel_seq FROM memory_cutoff WHERE channel_id='g1' AND partner_id='p1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let old_seq: i64 = db
            .query_row("SELECT channel_seq FROM message WHERE id='m1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(old_seq <= cutoff);
    }

    #[test]
    fn forgotten_messages_keep_showing_up_as_quote_targets() {
        let mut db = memory();
        db.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m1','g1',1,'q1','owner','You','owner','desktop','old question',1);
             INSERT INTO recipient VALUES('m1','p1');
             INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('r1','m1','p1','desktop','completed');",
        )
        .unwrap();
        let _ = forget(&mut db, "t1", "p1", cmd("f1")).unwrap();
        // A reply written after the forget still quotes the forgotten message.
        let tx = db.transaction().unwrap();
        crate::commands::Change::Message("g1", "m4")
            .append(&tx, 4, None)
            .unwrap();
        tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,reply_to)
             SELECT 'm4',c.id,c.channel_seq,'q4',p.id,p.name,p.avatar,'desktop','引用旧问题',4,'m1'
             FROM channel c,profile p WHERE c.id='g1' AND p.id='owner'",
            [],
        )
        .unwrap();
        tx.commit().unwrap();
        let page = crate::db::messages(&db, "g1", None, 10).unwrap();
        // The forgotten message itself is still readable…
        let old = page.items.iter().find(|m| m.id == "m1").unwrap();
        assert_eq!(old.text, "old question");
        // …and the new reply carries its quote metadata.
        let reply = page.items.iter().find(|m| m.id == "m4").unwrap();
        let quote = reply.reply_to.as_ref().unwrap();
        assert_eq!(quote.id, "m1");
        assert_eq!(quote.channel_seq, 1);
        assert_eq!(quote.author_id, "owner");
        assert_eq!(quote.author_name, "You");
        assert_eq!(quote.text, "old question");
        // Events carry the same quote.
        let events = crate::db::events(&db, 0, crate::db::BATCH).unwrap();
        let created = events
            .items
            .iter()
            .find(|e| e.message.as_ref().map(|m| m.id.as_str()) == Some("m4"))
            .unwrap();
        assert_eq!(
            created
                .message
                .as_ref()
                .unwrap()
                .reply_to
                .as_ref()
                .unwrap()
                .id,
            "m1"
        );
    }
}
