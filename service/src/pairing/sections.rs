//! Local desktop only. The TLS gateway authenticates and authorizes each read.
use super::*;
use serde_json::{Value, json};

pub(crate) async fn read(
    State(app): State<App>,
    Path((channel, section, offset)): Path<(String, String, u32)>,
) -> Result<Json<Vec<Value>>> {
    app.db
        .call(move |db| page(db, &channel, &section, offset).map(Json))
        .await
}

fn page(db: &Connection, channel: &str, section: &str, offset: u32) -> Result<Vec<Value>> {
    let team: String = db
        .query_row(
            "SELECT team_id FROM live_channel WHERE id=? AND kind='team'",
            [channel],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Invalid)?;
    // One extra row indicates whether the gateway should issue a continuation.
    let sql = match section {
        "tasks" => "SELECT t.id,t.title,t.status,COALESCE(m.nickname,p.name),t.description,t.updated_at,
          (SELECT json_group_array(d.title) FROM task d WHERE d.channel_id=t.channel_id
             AND d.id IN (SELECT value FROM json_each(CASE WHEN json_valid(t.blocked_by) THEN t.blocked_by ELSE '[]' END))
             AND lower(trim(d.status)) NOT IN ('done','completed','complete','closed','resolved'))
          FROM task t LEFT JOIN claim k ON k.task_id=t.id AND k.version=t.version
          LEFT JOIN partner p ON p.id=COALESCE(t.owner_id,k.partner_id)
          LEFT JOIN membership m ON m.team_id=?2 AND m.partner_id=p.id
          WHERE t.channel_id=?1 ORDER BY t.position,t.created_at,t.id LIMIT 31 OFFSET ?3",
        "submissions" => "SELECT s.id,s.title,COALESCE(m.nickname,p.name),s.version,s.created_at,s.summary,s.files_json
          FROM submission_report s JOIN partner p ON p.id=s.partner_id
          LEFT JOIN membership m ON m.team_id=?2 AND m.partner_id=p.id
          WHERE s.channel_id=?1 ORDER BY s.created_at DESC,s.id LIMIT 31 OFFSET ?3",
        "memory" => "SELECT id,text,updated_at FROM team_memory
          WHERE team_id=?2 ORDER BY updated_at DESC,id LIMIT 31 OFFSET ?3",
        // Match the desktop completion day, excluding private direct conversations.
        "usage" => "WITH periods(period,start) AS (VALUES
          ('day',date('now','localtime')),('week',date('now','localtime','-6 days','weekday 1')))
          SELECT COALESCE(n.nickname,p.name),z.model,period,
            CASE WHEN count(z.input)=count(*) THEN sum(z.input) END,
            CASE WHEN count(z.output)=count(*) THEN sum(z.output) END
          FROM message a JOIN run r ON r.message_id=a.id JOIN run_result z ON z.run_id=r.id
          JOIN partner p ON p.id=r.partner_id LEFT JOIN membership n ON n.team_id=?2 AND n.partner_id=p.id
          JOIN periods ON date(z.completed_at/1000,'unixepoch','localtime') BETWEEN start AND date('now','localtime')
          WHERE a.channel_id=?1 GROUP BY period,p.id,z.model ORDER BY period,p.id,z.model LIMIT 31 OFFSET ?3",
        _ => return Err(Error::Invalid),
    };
    let mut stmt = db.prepare_cached(sql)?;
    let rows = stmt.query_map(params![channel, team, offset], |row| {
        let text = |i: usize| row.get::<_, String>(i);
        let optional = |i: usize| row.get::<_, Option<String>>(i);
        let number = |i: usize| row.get::<_, i64>(i);
        let list = |i: usize| -> rusqlite::Result<Vec<String>> {
            Ok(optional(i)?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
        };
        Ok(match section {
            "tasks" => json!({"id":text(0)?, "title":text(1)?, "status":crate::collaboration_reads::canonical_status(&text(2)?),
                "owner":optional(3)?, "description":optional(4)?, "updatedAt":number(5)?, "waitingFor":list(6)?}),
            "submissions" => json!({"id":text(0)?, "title":text(1)?, "partner":text(2)?, "version":number(3)?,
                "createdAt":number(4)?, "summary":text(5)?, "files":list(6)?.iter().filter_map(|s|s.rsplit(['/', '\\']).next()).collect::<Vec<_>>()}),
            "memory" => json!({"id":text(0)?, "text":text(1)?, "updatedAt":number(2)?}),
            _ => json!({"partner":text(0)?, "model":optional(1)?, "period":text(2)?,
                "inputTokens":row.get::<_,Option<i64>>(3)?, "outputTokens":row.get::<_,Option<i64>>(4)?}),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn section_pages_only_read_the_selected_live_team() {
        let db = Connection::open_in_memory().unwrap();
        for (i, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if i == 0 {
                db.execute_batch(include_str!("../../migrations/demo.sql"))
                    .unwrap();
            }
        }
        db.execute_batch(r#"
          INSERT INTO task(id,channel_id,title,status,device_id,owner_id,blocked_by) VALUES
            ('a','general','a','doing','desktop','codex','["b","c"]'),
            ('b','general','wait','pending','desktop',NULL,'[]'),
            ('c','lab','private','pending','desktop',NULL,'[]');
          INSERT INTO submission_report(id,channel_id,partner_id,title,summary,files_json,version,created_at)
            VALUES('s','general','codex','done','ok','["C:\\private\\a.txt","/tmp/b.txt"]',1,1);
          INSERT INTO team_memory(id,team_id,text,created_at,updated_at) VALUES('m','home','remember',1,1);
          INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
            VALUES('a','general',1,'a','user','user','','desktop','hi',1),('b','direct',1,'b','user','user','','desktop','other',1);
          INSERT INTO recipient(message_id,partner_id) VALUES('a','codex'),('b','codex');
          INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('a','a','codex','desktop','completed'),('b','b','codex','desktop','completed');
          INSERT INTO run_result(run_id,reply_id,model,input,output,completed_at) VALUES
            ('a','a','model',4,8,unixepoch()*1000),('b','b','model',99,99,unixepoch()*1000);
        "#).unwrap();
        let before = db.total_changes();
        let tasks = page(&db, "general", "tasks", 0).unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["waitingFor"], json!(["wait"]));
        assert_eq!(tasks[0]["owner"], "Codex");
        assert_eq!(
            page(&db, "general", "submissions", 0).unwrap()[0]["files"],
            json!(["a.txt", "b.txt"])
        );
        assert_eq!(page(&db, "general", "memory", 0).unwrap().len(), 1);
        assert!(page(&db, "lab", "memory", 0).unwrap().is_empty());
        let usage = page(&db, "general", "usage", 0).unwrap();
        assert_eq!(usage.len(), 2);
        assert!(
            usage
                .iter()
                .all(|r| r["inputTokens"] == 4 && r["outputTokens"] == 8)
        );
        assert!(page(&db, "direct", "usage", 0).is_err());
        assert!(page(&db, "general", "other", 0).is_err());
        assert_eq!(db.total_changes(), before);
    }
}
