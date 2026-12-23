//! Integration tests for the collaboration reads. The module is compiled standalone through a
//! path attribute until it is wired into the service crate. Only synthetic in-memory data.

#[path = "../src/collaboration_reads.rs"]
mod collaboration_reads;

use collaboration_reads::{
    SUMMARY_PAGE, board, board_after, open_questions, submissions, summaries, summaries_before,
    unread_summaries, unread_summary_page,
};
use rusqlite::{Connection, Error};

const SCHEMA: &str = concat!(
    include_str!("../migrations/001.sql"),
    include_str!("../migrations/002.sql"),
    include_str!("../migrations/013.sql"),
    include_str!("../migrations/015.sql"),
    include_str!("../migrations/016.sql"),
    include_str!("../migrations/019.sql"),
    include_str!("../migrations/020.sql"),
    // S231: question.kind / question.payload read by open_questions.
    include_str!("../migrations/028_goal_board.sql")
);

const SEED: &str = "
INSERT INTO team(id,device_id,name) VALUES('lab','desktop','Lab');
INSERT INTO team(id,device_id,name) VALUES('empty','desktop','Empty');
INSERT INTO channel(id,team_id,name,kind) VALUES('lab-general','lab','Lab','team');
INSERT INTO channel(id,team_id,name,kind) VALUES('quiet','home','Quiet','team');
INSERT INTO channel(id,team_id,name,kind) VALUES('lonely','empty','Lonely','team');

INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('p1','desktop','test','Partner One','a1');
INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('p2','desktop','test','Partner Two','a2');

INSERT INTO question(id,channel_id,partner_id,body,state,reply,options) VALUES
 ('q-b','general','p2','second','open',NULL,NULL),
 ('q-a','general','p1','first','open',NULL,'[\"甲\",\"乙\"]'),
 ('q-e','general','p1','third','open',NULL,NULL),
 ('q-c','general','p1','answered one','answered','yes',NULL),
 ('q-d','general','p2','dismissed one','dismissed',NULL,NULL),
 ('q-lab','lab-general','p1','lab question','open',NULL,NULL);

INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES
 ('task-a','general','同名任务',2,'in_progress','desktop'),
 ('task-b','general','同名任务',2,'todo','desktop'),
 ('task-c','general','另一个任务',1,'done','desktop'),
 ('task-lab','lab-general','同名任务',1,'todo','desktop');

UPDATE task SET description='first desc', blocked_by='[\"task-b\"]', owner_id='p1', updated_at=77 WHERE id='task-a';
UPDATE task SET blocked_by='not json' WHERE id='task-c';

INSERT INTO claim(task_id,version,partner_id,created_at) VALUES
 ('task-a',1,'p1',10),
 ('task-a',2,'p2',20),
 ('task-b',1,'p1',30),
 ('task-c',1,'p1',40),
 ('task-lab',1,'p2',50);

INSERT INTO submission_report(id,channel_id,partner_id,task_id,title,summary,commit_ref,files_json,state,version,source_message_id,review_note,reviewed_at,created_at) VALUES
 ('sub-b','general','p2','task-a','Report.md','v1 summary',NULL,NULL,'submitted',1,'m-b',NULL,NULL,500),
 ('sub-a','general','p1','task-a','Report.md','v2 summary','abc1234','[\"src/a.ts\",\"src/b.ts\"]','accepted',2,'m-a',NULL,530,500),
 ('sub-d','general','p2',NULL,'Plan.md','plan summary',NULL,'[]','returned',1,'m-d','补测试',520,500),
 ('sub-e','general','p1','task-c','Later.md','later',NULL,'not json','submitted',1,'m-e',NULL,NULL,900),
 ('sub-lab','lab-general','p1','task-lab','Lab.md','lab',NULL,NULL,'submitted',1,'m-lab',NULL,NULL,999);
";

fn seeded() -> Connection {
    let conn = Connection::open_in_memory().expect("open in-memory sqlite");
    conn.execute_batch("PRAGMA foreign_keys=ON;")
        .expect("enable foreign keys");
    conn.execute_batch(SCHEMA).expect("apply 001.sql");
    conn.execute_batch(SEED).expect("seed synthetic rows");
    conn
}

#[test]
fn open_questions_returns_only_open_rows_of_the_channel_by_id() {
    let conn = seeded();
    let rows = open_questions(&conn, "general", 100).unwrap();
    let got: Vec<(&str, &str, &str)> = rows
        .iter()
        .map(|r| (r.id.as_str(), r.partner_id.as_str(), r.body.as_str()))
        .collect();
    assert_eq!(
        got,
        vec![
            ("q-a", "p1", "first"),
            ("q-b", "p2", "second"),
            ("q-e", "p1", "third"),
        ]
    );

    let lab = open_questions(&conn, "lab-general", 100).unwrap();
    assert_eq!(lab.len(), 1);
    assert_eq!(lab[0].id, "q-lab");
    assert_eq!(lab[0].body, "lab question");

    let limited = open_questions(&conn, "general", 2).unwrap();
    let ids: Vec<&str> = limited.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["q-a", "q-b"]);
}

#[test]
fn board_matches_claim_on_current_version_and_keeps_same_named_tasks_apart() {
    let conn = seeded();
    let rows = board(&conn, "general", 100).unwrap();
    assert_eq!(rows.len(), 3);

    // task-a: v2 claim wins over the stale v1 claim.
    assert_eq!(rows[0].id, "task-a");
    assert_eq!(rows[0].title, "同名任务");
    assert_eq!(rows[0].status, "in_progress");
    assert_eq!(rows[0].version, 2);
    assert_eq!(rows[0].device_id, "desktop");
    assert_eq!(rows[0].partner_id.as_deref(), Some("p2"));
    assert_eq!(rows[0].description.as_deref(), Some("first desc"));
    assert_eq!(rows[0].owner_id.as_deref(), Some("p1"));
    assert_eq!(rows[0].blocked_by, vec!["task-b".to_string()]);
    assert_eq!(rows[0].updated_at, 77);

    // task-b: same title, only a v1 claim while the task is on v2 -> unclaimed.
    // Legacy status 'todo' is mapped to 'pending' on read.
    assert_eq!(rows[1].id, "task-b");
    assert_eq!(rows[1].title, "同名任务");
    assert_eq!(rows[1].status, "pending");
    assert_eq!(rows[1].version, 2);
    assert_eq!(rows[1].device_id, "desktop");
    assert_eq!(rows[1].partner_id, None);
    assert_eq!(rows[1].description, None);
    assert_eq!(rows[1].owner_id, None);
    assert!(rows[1].blocked_by.is_empty());
    assert_eq!(rows[1].updated_at, 0);

    // Legacy status 'done' is mapped to 'completed' on read; malformed blocked_by reads as [].
    assert_eq!(rows[2].id, "task-c");
    assert_eq!(rows[2].title, "另一个任务");
    assert_eq!(rows[2].status, "completed");
    assert_eq!(rows[2].version, 1);
    assert_eq!(rows[2].partner_id.as_deref(), Some("p1"));
    assert!(rows[2].blocked_by.is_empty());

    let lab = board(&conn, "lab-general", 100).unwrap();
    assert_eq!(lab.len(), 1);
    assert_eq!(lab[0].id, "task-lab");
    assert_eq!(lab[0].title, "同名任务");
    assert_eq!(lab[0].version, 1);
    assert_eq!(lab[0].partner_id.as_deref(), Some("p2"));

    let limited = board(&conn, "general", 2).unwrap();
    let ids: Vec<&str> = limited.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["task-a", "task-b"]);

    // Pagination by task id: strictly greater ids only.
    let after = board_after(&conn, "general", "task-a", 100).unwrap();
    let ids: Vec<&str> = after.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["task-b", "task-c"]);
    let page = board_after(&conn, "general", "task-a", 1).unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].id, "task-b");
}

#[test]
fn submissions_return_channel_report_rows_newest_first_tie_broken_by_id() {
    let conn = seeded();
    let rows = submissions(&conn, "general", 100).unwrap();
    let got: Vec<(&str, &str, i64, &str, i64)> = rows
        .iter()
        .map(|r| {
            (
                r.id.as_str(),
                r.name.as_str(),
                r.version,
                r.partner_id.as_str(),
                r.created_at,
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            // created_at 900 comes first.
            ("sub-e", "Later.md", 1, "p1", 900),
            // Three submissions share created_at 500; tie-broken by submission id ascending.
            ("sub-a", "Report.md", 2, "p1", 500),
            ("sub-b", "Report.md", 1, "p2", 500),
            ("sub-d", "Plan.md", 1, "p2", 500),
        ]
    );
    // Optional fields are read from submission_report, and malformed/empty files_json is omitted.
    assert_eq!(rows[0].summary.as_deref(), Some("later"));
    assert_eq!(rows[0].files, None);
    assert_eq!(rows[0].state.as_deref(), Some("submitted"));
    assert_eq!(rows[0].task_id.as_deref(), Some("task-c"));
    assert_eq!(rows[1].summary.as_deref(), Some("v2 summary"));
    assert_eq!(rows[1].commit.as_deref(), Some("abc1234"));
    assert_eq!(
        rows[1].files.as_deref(),
        Some(["src/a.ts".to_string(), "src/b.ts".to_string()].as_slice())
    );
    assert_eq!(rows[1].state.as_deref(), Some("accepted"));
    assert_eq!(rows[1].task_id.as_deref(), Some("task-a"));
    assert_eq!(rows[1].reviewed_at, Some(530));
    assert_eq!(rows[2].commit, None);
    assert_eq!(rows[2].files, None);
    assert_eq!(rows[2].state.as_deref(), Some("submitted"));
    assert_eq!(rows[3].files, None);
    assert_eq!(rows[3].state.as_deref(), Some("returned"));
    assert_eq!(rows[3].task_id, None);
    assert_eq!(rows[3].review_note.as_deref(), Some("补测试"));
    assert_eq!(rows[3].reviewed_at, Some(520));

    let lab = submissions(&conn, "lab-general", 100).unwrap();
    assert_eq!(lab.len(), 1);
    assert_eq!(lab[0].id, "sub-lab");
    assert_eq!(lab[0].name, "Lab.md");
    assert_eq!(lab[0].version, 1);
    assert_eq!(lab[0].partner_id, "p1");
    assert_eq!(lab[0].created_at, 999);

    let limited = submissions(&conn, "general", 2).unwrap();
    let ids: Vec<&str> = limited.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["sub-e", "sub-a"]);
}

#[test]
fn empty_channels_and_teams_without_members_return_empty_lists() {
    let conn = seeded();
    // Channel that exists but has no collaboration rows.
    assert!(open_questions(&conn, "quiet", 100).unwrap().is_empty());
    assert!(board(&conn, "quiet", 100).unwrap().is_empty());
    assert!(submissions(&conn, "quiet", 100).unwrap().is_empty());
    // Team with no membership rows and its channel.
    let members: i64 = conn
        .query_row(
            "SELECT count(*) FROM membership WHERE team_id='empty'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(members, 0);
    assert!(open_questions(&conn, "lonely", 100).unwrap().is_empty());
    assert!(board(&conn, "lonely", 100).unwrap().is_empty());
    assert!(submissions(&conn, "lonely", 100).unwrap().is_empty());
    // Unknown channel id also returns empty lists.
    assert!(
        open_questions(&conn, "no-such-channel", 100)
            .unwrap()
            .is_empty()
    );
    assert!(board(&conn, "no-such-channel", 100).unwrap().is_empty());
    assert!(
        submissions(&conn, "no-such-channel", 100)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn invalid_limit_is_rejected_with_parameter_name() {
    let conn = seeded();
    for limit in [0, -1, 101, i64::MIN, i64::MAX] {
        let err = open_questions(&conn, "general", limit).unwrap_err();
        assert!(
            matches!(err, Error::InvalidParameterName(ref name) if name == "limit"),
            "open_questions({limit}) returned {err:?}"
        );
        let err = board(&conn, "general", limit).unwrap_err();
        assert!(
            matches!(err, Error::InvalidParameterName(ref name) if name == "limit"),
            "board({limit}) returned {err:?}"
        );
        let err = submissions(&conn, "general", limit).unwrap_err();
        assert!(
            matches!(err, Error::InvalidParameterName(ref name) if name == "limit"),
            "submissions({limit}) returned {err:?}"
        );
    }
    // Boundary values 1 and 100 are valid.
    assert_eq!(open_questions(&conn, "general", 1).unwrap().len(), 1);
    assert_eq!(open_questions(&conn, "general", 100).unwrap().len(), 3);
    assert_eq!(board(&conn, "general", 1).unwrap().len(), 1);
    assert_eq!(submissions(&conn, "general", 1).unwrap().len(), 1);
}

#[test]
fn rows_serialize_with_camel_case_keys() {
    let conn = seeded();

    let question = &open_questions(&conn, "general", 1).unwrap()[0];
    let value = serde_json::to_value(question).unwrap();
    assert_eq!(value["id"], "q-a");
    assert_eq!(value["partnerId"], "p1");
    assert_eq!(value["body"], "first");
    assert_eq!(value["options"], serde_json::json!(["甲", "乙"]));
    assert!(value.get("partner_id").is_none());
    let no_options =
        serde_json::to_value(&open_questions(&conn, "general", 2).unwrap()[1]).unwrap();
    assert!(no_options.get("options").is_none());

    let rows = board(&conn, "general", 100).unwrap();
    let claimed = serde_json::to_value(&rows[0]).unwrap();
    assert_eq!(claimed["deviceId"], "desktop");
    assert_eq!(claimed["partnerId"], "p2");
    assert_eq!(claimed["description"], "first desc");
    assert_eq!(claimed["ownerId"], "p1");
    assert_eq!(claimed["blockedBy"], serde_json::json!(["task-b"]));
    assert_eq!(claimed["updatedAt"], 77);
    assert!(claimed.get("device_id").is_none());
    assert!(claimed.get("owner_id").is_none());
    assert!(claimed.get("blocked_by").is_none());
    let unclaimed = serde_json::to_value(&rows[1]).unwrap();
    assert!(unclaimed["partnerId"].is_null());
    assert!(unclaimed["description"].is_null());
    assert!(unclaimed["ownerId"].is_null());
    assert_eq!(unclaimed["blockedBy"], serde_json::json!([]));

    let submission = &submissions(&conn, "general", 1).unwrap()[0];
    let value = serde_json::to_value(submission).unwrap();
    assert_eq!(value["id"], "sub-e");
    assert_eq!(value["name"], "Later.md");
    assert_eq!(value["version"], 1);
    assert_eq!(value["partnerId"], "p1");
    assert_eq!(value["summary"], "later");
    assert_eq!(value["state"], "submitted");
    assert_eq!(value["taskId"], "task-c");
    assert_eq!(value["createdAt"], 900);
    assert!(value.get("artifact_id").is_none());
    assert!(value.get("artifactId").is_none());
    assert!(value.get("commit").is_none());
    assert!(value.get("files").is_none());
    assert!(value.get("reviewNote").is_none());
    assert!(value.get("reviewedAt").is_none());
    assert!(value.get("created_at").is_none());
    for snake in ["partner_id", "task_id", "review_note", "reviewed_at"] {
        assert!(
            value.get(snake).is_none(),
            "unexpected snake_case key {snake}"
        );
    }

    let returned = serde_json::to_value(&submissions(&conn, "general", 100).unwrap()[3]).unwrap();
    assert_eq!(returned["reviewNote"], "补测试");
    assert_eq!(returned["reviewedAt"], 520);
    assert!(returned.get("files").is_none());
    let accepted = serde_json::to_value(&submissions(&conn, "general", 100).unwrap()[1]).unwrap();
    assert_eq!(accepted["commit"], "abc1234");
    assert_eq!(
        accepted["files"],
        serde_json::json!(["src/a.ts", "src/b.ts"])
    );
    assert_eq!(accepted["reviewedAt"], 530);
}

#[test]
fn task_change_questions_carry_kind_and_payload() {
    let conn = seeded();
    // Plain questions omit `kind` / `payload` (unchanged JSON for older clients).
    let plain = serde_json::to_value(&open_questions(&conn, "general", 1).unwrap()[0]).unwrap();
    assert!(plain.get("kind").is_none());
    assert!(plain.get("payload").is_none());

    let payload = serde_json::json!({
        "taskId": "task-a",
        "field": "title",
        "from": "旧标题",
        "to": "新标题",
        "reason": "太笼统",
        "discussedBy": ["p1", "p2"],
        "expectedUpdatedAt": 77,
    });
    conn.execute(
        "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,kind,payload)
         VALUES('q-change','general','p1','想改标题','open',NULL,NULL,'task_change',?1)",
        [payload.to_string()],
    )
    .unwrap();
    let rows = open_questions(&conn, "general", 100).unwrap();
    let change = rows.iter().find(|r| r.id == "q-change").unwrap();
    assert_eq!(change.kind.as_deref(), Some("task_change"));
    let value = serde_json::to_value(change).unwrap();
    assert_eq!(value["kind"], "task_change");
    assert_eq!(value["payload"], payload);

    // A `task_change` row with a malformed payload still lists, without `payload`.
    conn.execute(
        "INSERT INTO question(id,channel_id,partner_id,body,state,kind,payload)
         VALUES('q-broken','general','p1','坏卡片','open','task_change','not json')",
        [],
    )
    .unwrap();
    let rows = open_questions(&conn, "general", 100).unwrap();
    let broken = rows.iter().find(|r| r.id == "q-broken").unwrap();
    assert_eq!(broken.kind.as_deref(), Some("task_change"));
    let value = serde_json::to_value(broken).unwrap();
    assert!(value.get("payload").is_none());
}

const SUMMARY_SEED: &str = "
INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq) VALUES
 ('lab-general','round-a',1,'旧版无讯息',10,'p1',NULL,NULL,1,1),
 ('lab-general','round-a',2,'新版未读',20,'p1','m-a',NULL,1,2),
 ('lab-general','round-b',1,'已读总结',30,'p2','m-b',35,3,4),
 ('lab-general','round-c',1,'被覆盖的旧版',40,'p1','m-c1',NULL,5,5),
 ('lab-general','round-c',2,'最新未读版',50,'p2','m-c2',NULL,5,6),
 ('lab-general','round-d',1,'旧版有讯息',60,'p1','m-d',NULL,7,7),
 ('lab-general','round-d',2,'新版无讯息',65,'p1',NULL,NULL,7,8),
 ('quiet','round-q',1,'别的频道',70,'p1','m-q',NULL,1,1);
";

fn seeded_summaries() -> Connection {
    let conn = seeded();
    conn.execute_batch(SUMMARY_SEED).expect("seed summary rows");
    conn
}

#[test]
fn summaries_keep_latest_version_per_round_shown_newest_first() {
    let conn = seeded_summaries();
    let rows = summaries(&conn, "lab-general", 100).unwrap();
    let got: Vec<(&str, i64, &str)> = rows
        .iter()
        .map(|r| (r.round_id.as_str(), r.version, r.body.as_str()))
        .collect();
    assert_eq!(
        got,
        vec![
            ("round-c", 2, "最新未读版"),
            ("round-b", 1, "已读总结"),
            ("round-a", 2, "新版未读"),
        ]
    );
    // The latest version of round-d has no message (legacy-style), so the round is hidden
    // even though an older version carries a message id.
    assert!(rows.iter().all(|r| r.round_id != "round-d"));
    // Other channels are isolated.
    assert_eq!(summaries(&conn, "quiet", 100).unwrap().len(), 1);
    assert!(summaries(&conn, "general", 100).unwrap().is_empty());
    assert!(summaries(&conn, "no-such-channel", 100).unwrap().is_empty());
}

#[test]
fn unread_summaries_counts_only_latest_versions_with_a_message() {
    let conn = seeded_summaries();
    // round-a v2 and round-c v2 are unread; round-c v1 and round-d v1 are not latest;
    // round-b is read; round-d v2 has no message.
    assert_eq!(unread_summaries(&conn, "lab-general").unwrap(), 2);
    assert_eq!(unread_summaries(&conn, "quiet").unwrap(), 1);
    assert_eq!(unread_summaries(&conn, "general").unwrap(), 0);
    assert_eq!(unread_summaries(&conn, "no-such-channel").unwrap(), 0);

    // Marking everything up to the current row read drops the count to zero.
    conn.execute(
        "UPDATE round_summary SET read_at=99 WHERE channel_id='lab-general' AND message_id IS NOT NULL",
        [],
    )
    .unwrap();
    assert_eq!(unread_summaries(&conn, "lab-general").unwrap(), 0);
}

#[test]
fn unread_summaries_counts_only_the_same_newest_100_window_as_summaries() {
    let conn = seeded_summaries();
    // 101 rounds in "general": newest 100 are r002..r101 (by rowid), oldest r001 falls
    // outside the window that Collaboration.summaries shows.
    for i in 1..=101 {
        let round = format!("r{i:03}");
        let message = format!("m-r{i:03}");
        let read_at: Option<i64> = if i == 1 { None } else { Some(2000 + i) };
        conn.execute(
            "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
             VALUES('general',?,1,?,?,?,?,?,1,1)",
            rusqlite::params![round, format!("body {i}"), 1000 + i, "p1", message, read_at],
        )
        .unwrap();
    }
    let rows = summaries(&conn, "general", SUMMARY_PAGE).unwrap();
    assert_eq!(rows.len(), 100);
    assert!(rows.iter().all(|r| r.round_id != "r001"));
    assert!(rows.iter().all(|r| r.read_at.is_some()));
    // r001 is unread but outside the visible 100 rows, so the badge stays 0.
    assert_eq!(unread_summaries(&conn, "general").unwrap(), 0);

    // The dedicated phone view filters unread rows first, even when the desktop badge is zero.
    let pending = unread_summary_page(&conn, "general", 1).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].round_id, "r001");

    // Making one visible row unread makes the badge match the visible list exactly.
    conn.execute(
        "UPDATE round_summary SET read_at=NULL WHERE channel_id='general' AND round_id='r002'",
        [],
    )
    .unwrap();
    let rows = summaries(&conn, "general", SUMMARY_PAGE).unwrap();
    assert_eq!(rows.len(), 100);
    assert_eq!(rows.iter().filter(|r| r.read_at.is_none()).count(), 1);
    assert_eq!(unread_summaries(&conn, "general").unwrap(), 1);
    let pending = unread_summary_page(&conn, "general", 1).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].round_id, "r002");
}

#[test]
fn summaries_validate_limit_and_filter_within_limit() {
    let conn = seeded_summaries();
    for limit in [0, -1, 101, i64::MIN, i64::MAX] {
        let err = summaries(&conn, "lab-general", limit).unwrap_err();
        assert!(
            matches!(err, Error::InvalidParameterName(ref name) if name == "limit"),
            "summaries({limit}) returned {err:?}"
        );
    }
    let one = summaries(&conn, "lab-general", 1).unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].round_id, "round-c");
    assert_eq!(summaries(&conn, "lab-general", 2).unwrap().len(), 2);
    assert_eq!(summaries(&conn, "lab-general", 100).unwrap().len(), 3);
}

#[test]
fn summary_rows_serialize_with_camel_case_keys() {
    let conn = seeded_summaries();
    let row = &summaries(&conn, "lab-general", 100).unwrap()[0];
    assert_eq!(row.message_id.as_deref(), Some("m-c2"));
    assert_eq!(row.author_partner_id.as_deref(), Some("p2"));
    assert_eq!(row.created_at, 50);
    assert!(row.read_at.is_none());
    assert_eq!(row.range_start_seq, 5);
    assert_eq!(row.range_end_seq, 6);
    let value = serde_json::to_value(row).unwrap();
    assert_eq!(value["roundId"], "round-c");
    assert_eq!(value["version"], 2);
    assert_eq!(value["body"], "最新未读版");
    assert_eq!(value["messageId"], "m-c2");
    assert_eq!(value["authorPartnerId"], "p2");
    assert_eq!(value["createdAt"], 50);
    assert!(value["readAt"].is_null());
    assert_eq!(value["rangeStartSeq"], 5);
    assert_eq!(value["rangeEndSeq"], 6);
    for snake in [
        "round_id",
        "message_id",
        "author_partner_id",
        "created_at",
        "read_at",
        "range_start_seq",
        "range_end_seq",
    ] {
        assert!(
            value.get(snake).is_none(),
            "unexpected snake_case key {snake}"
        );
    }
    // The paging cursor leans on SQLite rowid, but rowid itself is never part of the wire shape.
    assert!(value.get("rowid").is_none(), "rowid must not be serialized");
    let read_row = &summaries(&conn, "lab-general", 100).unwrap()[1];
    let value = serde_json::to_value(read_row).unwrap();
    assert_eq!(value["readAt"], 35);
}

#[test]
fn summaries_before_walks_older_rows_by_rowid() {
    let conn = seeded_summaries();
    let all = summaries(&conn, "lab-general", 100).unwrap();
    assert_eq!(all.len(), 3);
    let (newest, middle, oldest) = (all[0].rowid, all[1].rowid, all[2].rowid);
    assert!(newest > middle && middle > oldest);

    let older = summaries_before(&conn, "lab-general", newest, 100).unwrap();
    let ids: Vec<(&str, i64)> = older
        .iter()
        .map(|r| (r.round_id.as_str(), r.version))
        .collect();
    assert_eq!(ids, vec![("round-b", 1), ("round-a", 2)]);
    assert!(older.iter().all(|r| r.rowid < newest));

    let one = summaries_before(&conn, "lab-general", middle, 1).unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].round_id, "round-a");
    assert!(
        summaries_before(&conn, "lab-general", oldest, 100)
            .unwrap()
            .is_empty()
    );

    // Another channel is isolated, and an absurd cursor simply returns an empty page.
    let quiet_rowid = summaries(&conn, "quiet", 100).unwrap()[0].rowid;
    let quiet = summaries_before(&conn, "quiet", quiet_rowid, 100).unwrap();
    assert!(quiet.is_empty());
    assert_eq!(
        summaries_before(&conn, "quiet", 1_000_000, 100)
            .unwrap()
            .len(),
        1
    );
    assert!(
        summaries_before(&conn, "general", 1_000_000, 100)
            .unwrap()
            .is_empty()
    );

    for limit in [0, -1, 101, i64::MIN, i64::MAX] {
        let err = summaries_before(&conn, "lab-general", newest, limit).unwrap_err();
        assert!(
            matches!(err, Error::InvalidParameterName(ref name) if name == "limit"),
            "summaries_before({limit}) returned {err:?}"
        );
    }
}
