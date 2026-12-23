//! S83: per-team partner nicknames. Members live in `membership`; `nickname` is nullable,
//! trimmed to 1-40 characters with no control characters.
use crate::{
    Error, Result,
    commands::Change,
    db,
    dispatch::now,
    teams::{fingerprint, previous},
    wire::*,
};
use rusqlite::{Connection, OptionalExtension, params};

pub const NICKNAME_MAX: usize = 40;

/// Trimmed nickname: 1-40 characters, no control characters.
pub fn clean(raw: &str) -> Result<String> {
    let n = raw.trim();
    if n.is_empty() || n.chars().count() > NICKNAME_MAX || n.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(n.to_owned())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Digest<'a> {
    operation: &'static str,
    team_id: &'a str,
    partner_id: &'a str,
    nickname: Option<&'a str>,
}

/// Set (non-blank) or clear (null/blank) a team member's nickname. Idempotent by request id +
/// fingerprint; emits `channelsChanged` for the team's main channel.
pub fn set(db: &mut Connection, team: &str, partner: &str, cmd: SetNickname) -> Result<Event> {
    let key = cmd.request_id;
    let digest = fingerprint(
        &key,
        &Digest {
            operation: "setNickname",
            team_id: team,
            partner_id: partner,
            nickname: cmd.nickname.as_deref(),
        },
    )?;
    let tx = db.transaction()?;
    if let Some(seq) = previous(&tx, &key, &digest)? {
        return db::events(&tx, seq - 1, 1)?
            .items
            .pop()
            .ok_or(Error::Storage);
    }
    let nickname = match cmd.nickname.as_deref() {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => Some(clean(raw)?),
    };
    let member: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM active_member WHERE team_id=? AND partner_id=?)",
        params![team, partner],
        |r| r.get(0),
    )?;
    if !member {
        return Err(Error::Missing);
    }
    let channel: String = tx
        .query_row(
            "SELECT id FROM channel WHERE team_id=? AND kind='team' ORDER BY rowid LIMIT 1",
            [team],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    tx.execute(
        "UPDATE membership SET nickname=? WHERE team_id=? AND partner_id=?",
        params![nickname, team, partner],
    )?;
    let now = now(&tx)?;
    let seq = Change::Channels(&channel, team).append(&tx, now, Some((&key, &digest[..])))?;
    let event = db::events(&tx, seq - 1, 1)?
        .items
        .pop()
        .ok_or(Error::Storage)?;
    tx.commit()?;
    Ok(event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::teams::Edit;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        for sql in db::MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
                ('p1','desktop','openai','Alpha','openai'),
                ('p2','desktop','anthropic','Beta','anthropic'),
                ('p3','desktop','google','Gamma','google');
             INSERT INTO team(id,device_id,name) VALUES('t1','desktop','Team');
             INSERT INTO channel(id,team_id,name,kind) VALUES('c1','t1','Team','team');
             INSERT INTO membership(team_id,partner_id) VALUES('t1','p1'),('t1','p2');",
        )
        .unwrap();
        db
    }

    fn roster_of(members: &[TeamMember]) -> Vec<(&str, Option<&str>)> {
        members
            .iter()
            .map(|m| (m.partner_id.as_str(), m.nickname.as_deref()))
            .collect()
    }

    fn cmd(id: &str, nickname: Option<&str>) -> SetNickname {
        SetNickname {
            request_id: id.to_owned(),
            nickname: nickname.map(str::to_owned),
        }
    }

    fn nick(db: &Connection, partner: &str) -> Option<String> {
        db.query_row(
            "SELECT nickname FROM membership WHERE team_id='t1' AND partner_id=?",
            [partner],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn members(db: &Connection) -> Vec<TeamMember> {
        db::channels(db)
            .unwrap()
            .items
            .into_iter()
            .find(|c| c.id == "c1")
            .unwrap()
            .members
            .unwrap()
    }

    #[test]
    fn set_nickname_sets_trims_clears_and_replays_idempotently() {
        let mut db = fixture();
        let seq0 = db::seq(&db).unwrap();
        let event = set(&mut db, "t1", "p1", cmd("n1", Some("  小克  "))).unwrap();
        assert!(matches!(event.kind, EventKind::ChannelsChanged));
        assert_eq!(event.channel_id.as_deref(), Some("c1"));
        assert_eq!(event.entity_id, "t1");
        assert_eq!(nick(&db, "p1").as_deref(), Some("小克"));
        assert_eq!(
            roster_of(&members(&db)),
            vec![("p1", Some("小克")), ("p2", None)]
        );
        let seq1 = db::seq(&db).unwrap();
        assert_eq!(seq1, seq0 + 1);

        // Same request id + same body replays the original event without appending.
        let replay = set(&mut db, "t1", "p1", cmd("n1", Some("  小克  "))).unwrap();
        assert_eq!(replay.id, event.id);
        assert_eq!(replay.created_at, event.created_at);
        assert_eq!(db::seq(&db).unwrap(), seq1);

        // Same request id + different body (or a different partner) is key reuse.
        assert!(matches!(
            set(&mut db, "t1", "p1", cmd("n1", Some("别人"))),
            Err(Error::KeyReuse)
        ));
        assert!(matches!(
            set(&mut db, "t1", "p2", cmd("n1", None)),
            Err(Error::KeyReuse)
        ));

        // Change a nickname.
        let changed = set(&mut db, "t1", "p1", cmd("n2", Some(" Coder "))).unwrap();
        assert!(changed.id != event.id);
        assert_eq!(nick(&db, "p1").as_deref(), Some("Coder"));

        // Clear with a blank string, then set again and clear with null.
        set(&mut db, "t1", "p1", cmd("n3", Some("   "))).unwrap();
        assert_eq!(nick(&db, "p1"), None);
        assert!(members(&db)[0].nickname.is_none());
        set(&mut db, "t1", "p1", cmd("n4", Some("阿明"))).unwrap();
        assert_eq!(nick(&db, "p1").as_deref(), Some("阿明"));
        let cleared = set(&mut db, "t1", "p1", cmd("n5", None)).unwrap();
        assert!(matches!(cleared.kind, EventKind::ChannelsChanged));
        assert_eq!(nick(&db, "p1"), None);
        // Clearing an already-empty nickname with a fresh request id still succeeds.
        set(&mut db, "t1", "p1", cmd("n6", None)).unwrap();
        assert_eq!(nick(&db, "p1"), None);
    }

    #[test]
    fn set_nickname_validates_length_controls_membership_and_reuse() {
        let mut db = fixture();
        // 40 characters pass (trimmed), 41 fail and leave the row untouched.
        let forty = "字".repeat(40);
        set(
            &mut db,
            "t1",
            "p2",
            cmd("v1", Some(&format!("  {forty}  "))),
        )
        .unwrap();
        assert_eq!(nick(&db, "p2").as_deref(), Some(forty.as_str()));
        let forty_one = "字".repeat(41);
        for (i, bad) in [forty_one.as_str(), "坏\u{0007}称呼", "行\n列", "a\u{0085}b"]
            .iter()
            .enumerate()
        {
            assert!(
                matches!(
                    set(&mut db, "t1", "p2", cmd(&format!("vb{i}"), Some(bad))),
                    Err(Error::Invalid)
                ),
                "case {i}: {bad:?}"
            );
        }
        assert_eq!(nick(&db, "p2").as_deref(), Some(forty.as_str()));
        // p3 exists but is not an active member; unknown team/partner are rejected too.
        assert!(matches!(
            set(&mut db, "t1", "p3", cmd("m1", Some("路人"))),
            Err(Error::Missing)
        ));
        assert!(matches!(
            set(&mut db, "nope", "p1", cmd("m2", Some("小克"))),
            Err(Error::Missing)
        ));
        assert!(matches!(
            set(&mut db, "t1", "ghost", cmd("m3", Some("小克"))),
            Err(Error::Missing)
        ));
        // Hidden members are treated as non-members.
        db.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('t1','p2')",
            [],
        )
        .unwrap();
        assert!(matches!(
            set(&mut db, "t1", "p2", cmd("m4", Some("小美"))),
            Err(Error::Missing)
        ));
        assert_eq!(nick(&db, "p2").as_deref(), Some(forty.as_str()));
    }

    #[test]
    fn create_team_accepts_nicknames_only_for_its_members() {
        let mut db = fixture();
        let run = |db: &mut Connection, req: &str, nicknames: Option<Vec<TeamNickname>>| {
            let cmd = CreateTeam {
                request_id: req.to_owned(),
                name: Some("新团队".into()),
                member_ids: vec!["p1".into(), "p2".into()],
                first_message: None,
                nicknames,
            };
            crate::teams::edit(db, Edit::Create(cmd))
        };
        let result = run(
            &mut db,
            "c1",
            Some(vec![
                TeamNickname {
                    partner_id: "p1".into(),
                    nickname: " 阿明 ".into(),
                },
                TeamNickname {
                    partner_id: "p2".into(),
                    nickname: "小美".into(),
                },
            ]),
        )
        .unwrap();
        assert_eq!(result.team.name, "新团队");
        assert!(!result.team.id.is_empty());
        let roster = result.team.members.clone().unwrap();
        assert_eq!(
            roster_of(&roster),
            vec![("p1", Some("阿明")), ("p2", Some("小美"))]
        );
        // Replaying the same create returns the stored receipt with the same nicknames.
        let replay = run(
            &mut db,
            "c1",
            Some(vec![
                TeamNickname {
                    partner_id: "p1".into(),
                    nickname: " 阿明 ".into(),
                },
                TeamNickname {
                    partner_id: "p2".into(),
                    nickname: "小美".into(),
                },
            ]),
        )
        .unwrap();
        assert_eq!(
            roster_of(&replay.team.members.unwrap()),
            vec![("p1", Some("阿明")), ("p2", Some("小美"))]
        );

        // Without nicknames every member starts empty.
        let plain = run(&mut db, "c2", None).unwrap();
        assert_ne!(plain.team.id, result.team.id);
        assert!(
            plain
                .team
                .members
                .unwrap()
                .iter()
                .all(|m| m.nickname.is_none())
        );

        let fail = |db: &mut Connection, req: &str, list: Vec<TeamNickname>| {
            let cmd = CreateTeam {
                request_id: req.to_owned(),
                name: Some("坏团队".into()),
                member_ids: vec!["p1".into(), "p2".into()],
                first_message: None,
                nicknames: Some(list),
            };
            crate::teams::edit(db, Edit::Create(cmd))
        };
        let long = "字".repeat(41);
        for (i, list) in [
            // Not in member_ids (p3 is not a member).
            vec![TeamNickname {
                partner_id: "p3".into(),
                nickname: "路人".into(),
            }],
            // Duplicate partner entry.
            vec![
                TeamNickname {
                    partner_id: "p1".into(),
                    nickname: "甲".into(),
                },
                TeamNickname {
                    partner_id: "p1".into(),
                    nickname: "乙".into(),
                },
            ],
            // Blank, too long and control characters.
            vec![TeamNickname {
                partner_id: "p1".into(),
                nickname: "   ".into(),
            }],
            vec![TeamNickname {
                partner_id: "p1".into(),
                nickname: long,
            }],
            vec![TeamNickname {
                partner_id: "p1".into(),
                nickname: "坏\u{0001}".into(),
            }],
        ]
        .iter()
        .enumerate()
        {
            assert!(
                matches!(
                    fail(&mut db, &format!("bad{i}"), list.clone()),
                    Err(Error::Invalid)
                ),
                "case {i}"
            );
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM team WHERE name='坏团队'",
                [],
                |r| { r.get::<_, i64>(0) }
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn migration_014_upgrades_existing_memberships_with_null_nicknames() {
        let dir = std::env::temp_dir().join(format!("tellurion-nick-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tellurion.sqlite");
        {
            let db = Connection::open(&path).unwrap();
            db.pragma_update(None, "application_id", 0x54454c4ci64)
                .unwrap();
            for (i, sql) in db::MIGRATIONS.iter().enumerate().take(13) {
                db.execute_batch(sql).unwrap();
                db.pragma_update(None, "user_version", i as i64 + 1)
                    .unwrap();
            }
            db.execute_batch(
                "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
                    ('p1','desktop','openai','Alpha','openai'),
                    ('p2','desktop','anthropic','Beta','anthropic');
                 INSERT INTO team(id,device_id,name) VALUES('t2','desktop','Old');
                 INSERT INTO channel(id,team_id,name,kind) VALUES('c2','t2','Old','team');
                 INSERT INTO membership(team_id,partner_id) VALUES('t2','p1'),('t2','p2');",
            )
            .unwrap();
            let version: i64 = db
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(version, 13);
        }
        let mut db = Connection::open(&path).unwrap();
        db::migrate(&mut db, false).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, db::MIGRATIONS.len() as i64);
        let has_nickname = db
            .prepare("PRAGMA table_info(membership)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .iter()
            .any(|c| c == "nickname");
        assert!(has_nickname);
        let rows: Vec<(String, Option<String>)> = db
            .prepare(
                "SELECT partner_id,nickname FROM membership WHERE team_id='t2' ORDER BY partner_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows, vec![("p1".into(), None), ("p2".into(), None)]);
        // Existing rows can now be updated through the same table.
        set(&mut db, "t2", "p1", cmd("u1", Some("老友"))).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT nickname FROM membership WHERE team_id='t2' AND partner_id='p1'",
                [],
                |r| r.get::<_, Option<String>>(0)
            )
            .unwrap()
            .as_deref(),
            Some("老友")
        );
        // A brand new team can still be created and read back with nicknames.
        let created = crate::teams::edit(
            &mut db,
            Edit::Create(CreateTeam {
                request_id: "new1".into(),
                name: Some("Fresh".into()),
                member_ids: vec!["p1".into(), "p2".into()],
                first_message: None,
                nicknames: Some(vec![TeamNickname {
                    partner_id: "p2".into(),
                    nickname: "小贝".into(),
                }]),
            }),
        )
        .unwrap();
        assert_eq!(
            created
                .team
                .members
                .unwrap()
                .iter()
                .find(|m| m.partner_id == "p2")
                .unwrap()
                .nickname
                .as_deref(),
            Some("小贝")
        );
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
