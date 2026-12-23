use crate::{Error, Result, wire::*};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{mpsc, oneshot, watch};

const APP_ID: i64 = 0x54454c4c;
pub(crate) const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001.sql"),
    include_str!("../migrations/002.sql"),
    include_str!("../migrations/003.sql"),
    include_str!("../migrations/004.sql"),
    include_str!("../migrations/005.sql"),
    include_str!("../migrations/006.sql"),
    include_str!("../migrations/007.sql"),
    include_str!("../migrations/008.sql"),
    include_str!("../migrations/009.sql"),
    include_str!("../migrations/010.sql"),
    include_str!("../migrations/011.sql"),
    include_str!("../migrations/012.sql"),
    include_str!("../migrations/013.sql"),
    include_str!("../migrations/014.sql"),
    include_str!("../migrations/015.sql"),
    include_str!("../migrations/016.sql"),
    include_str!("../migrations/017.sql"),
    include_str!("../migrations/018.sql"),
    include_str!("../migrations/019.sql"),
    include_str!("../migrations/020.sql"),
    include_str!("../migrations/021_team_workspace.sql"),
    include_str!("../migrations/022_message_interrupted.sql"),
    include_str!("../migrations/023_file_edits.sql"),
    include_str!("../migrations/024_team_responder.sql"),
    include_str!("../migrations/025_cross_team_message.sql"),
    include_str!("../migrations/026_peer_dispatch.sql"),
    include_str!("../migrations/027_partner_limit.sql"),
    include_str!("../migrations/028_goal_board.sql"),
    include_str!("../migrations/029_duty.sql"),
    include_str!("../migrations/030_goal_guard.sql"),
    include_str!("../migrations/031_duty_guard.sql"),
    include_str!("../migrations/032_cron_brief.sql"),
    include_str!("../migrations/033_partner_access.sql"),
    include_str!("../migrations/034_team_archive.sql"),
    include_str!("../migrations/035_team_delete.sql"),
    include_str!("../migrations/036_workspace_extra_dirs.sql"),
    include_str!("../migrations/037_task_progress.sql"),
    include_str!("../migrations/038_reply_excerpt.sql"),
    include_str!("../migrations/039_command_record.sql"),
    include_str!("../migrations/040_member_permission.sql"),
];
pub const SCHEMA: i64 = MIGRATIONS.len() as i64;
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;
pub const MAX_TEXT: usize = 64 * 1024;
pub const BATCH: i64 = 64;
const MESSAGE_COLUMNS: &str = "SELECT m.id,m.channel_id,m.channel_seq,m.author_id,m.author_name,m.avatar,
    m.device_id,m.text,m.created_at,m.request_id,m.reply_to,q.author_id,q.author_name,q.channel_seq,q.text,m.kind,m.interrupted,
    ct.source_team_id,ct.source_team_name,ct.source_partner_id,ct.source_partner_name,ct.target_partner_id,
    m.peer_to,m.peer_chain_id,m.peer_report_to,
    (SELECT json_group_array(partner_id) FROM recipient WHERE message_id=m.id),m.reply_excerpt
    FROM message m LEFT JOIN message q ON q.id=m.reply_to
    LEFT JOIN cross_team_message ct ON ct.message_id=m.id";
/// Quote previews sent to the screen: longer texts keep their first N characters plus an ellipsis.
pub const QUOTE_SCREEN_CHARS: usize = 200;
/// S223: stored in `message.peer_to` when a partner message was addressed to the whole team.
pub(crate) const PEER_ALL: &str = "all";

/// Session-only temp tables created on every live connection (also reused by tests):
/// - `quota_window`: a new process may be logged into different provider accounts;
/// - `partner_daily_hold` (S402): daily-limit holds pushed by the desktop main process —
///   nothing is persisted, a restarted service starts empty and the app re-sends on reconnect.
pub(crate) fn create_temp_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TEMP TABLE quota_window (
            partner TEXT, bucket TEXT, minutes INTEGER, used INTEGER, resets INTEGER, observed INTEGER,
            PRIMARY KEY(partner,bucket,minutes)) STRICT;
        CREATE TEMP TABLE partner_daily_hold (
            partner_id TEXT PRIMARY KEY,
            until INTEGER NOT NULL
        ) STRICT;",
    )
}

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Db {
    queue: mpsc::Sender<Option<Job>>,
    pub changes: watch::Sender<i64>,
    attachments: Arc<PathBuf>,
}

impl Db {
    pub fn open(
        dir: &Path,
        demo: bool,
    ) -> std::result::Result<(Self, oneshot::Receiver<()>), Box<dyn std::error::Error>> {
        std::fs::create_dir_all(dir)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("service.lock"))?;
        lock.try_lock()?;
        let mut db = Connection::open(dir.join("tellurion.sqlite"))?;
        migrate(&mut db, demo)?;
        crate::housemates::archive_old_seats(&db)?;
        create_temp_tables(&db)?;
        crate::goal_board::watch_transfers(&db)?;
        crate::pairing::recover(&mut db).map_err(|_| "remote session recovery failed")?;
        crate::activity::recover(&mut db).map_err(|_| "direct activity recovery failed")?;
        crate::duty::recover(&mut db).map_err(|_| "duty wake recovery failed")?;
        let changes = watch::channel(seq(&db)?).0;
        let (queue, mut rx) = mpsc::channel::<Option<Job>>(128);
        let (done, stopped) = oneshot::channel();
        std::thread::Builder::new()
            .name("tellurion-db".into())
            .spawn(move || {
                while let Some(Some(job)) = rx.blocking_recv() {
                    job(&mut db);
                }
                drop(db);
                drop(lock);
                let _ = done.send(());
            })?;
        Ok((
            Self {
                queue,
                changes,
                attachments: Arc::new(dir.join("attachments")),
            },
            stopped,
        ))
    }

    /// Directory holding attachment blobs (`<local>/attachments`).
    pub fn attachments(&self) -> &Path {
        &self.attachments
    }

    pub async fn mutate<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let changes = self.changes.clone();
        self.call(move |db| {
            let result = f(db)?;
            let n = seq(db)?;
            changes.send_if_modified(|old| {
                if n > *old {
                    *old = n;
                    true
                } else {
                    false
                }
            });
            Ok(result)
        })
        .await
    }
    pub async fn stop(&self) {
        let _ = self.queue.send(None).await;
    }

    // One connection on its own thread. Snapshot + cursor are read in the same job.
    pub async fn call<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        self.queue
            .try_send(Some(Box::new(move |db| {
                let _ = tx.send(f(db));
            })))
            .map_err(|_| Error::Busy)?;
        rx.await.map_err(|_| Error::Busy)?
    }
}

pub(crate) fn migrate(
    db: &mut Connection,
    demo: bool,
) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let app: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !(0..=SCHEMA).contains(&version)
        || (version > 0 && app != APP_ID)
        || (version == 0
            && (app != 0
                || db.query_row("SELECT count(*) FROM sqlite_schema", [], |r| {
                    r.get::<_, i64>(0)
                })? != 0))
    {
        return Err("Unsupported database".into());
    }
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    if mode != "wal" {
        return Err("WAL unavailable".into());
    }
    if version == SCHEMA {
        return Ok(());
    }
    if version > 0 {
        let path = std::path::PathBuf::from(db.path().ok_or("No database file")?);
        let backup = path.with_extension(format!("sqlite.bak-v{version}-{}", uuid::Uuid::new_v4()));
        db.execute(
            "VACUUM INTO ?",
            [backup.to_str().ok_or("Invalid backup path")?],
        )?;
    }
    let tx = db.transaction()?;
    tx.pragma_update(None, "application_id", APP_ID)?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
        tx.execute_batch(sql)?;
        if i == 0 && demo {
            tx.execute_batch(include_str!("../migrations/demo.sql"))?;
        }
        tx.pragma_update(None, "user_version", i + 1)?;
    }
    if demo {
        tx.execute_batch(include_str!("../migrations/demo-summary.sql"))?;
    }
    if tx.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err("Invalid references".into());
    }
    tx.commit()?;
    Ok(())
}

pub fn seq(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT COALESCE(MAX(seq),0) FROM event", [], |r| r.get(0))
}
pub fn partners(db: &mut Connection) -> Result<PartnerList> {
    let mut stmt = db.prepare(
        "SELECT p.id,p.name,p.provider,p.avatar,p.model,p.effort,
                s.revision,s.brand,s.base_url,s.models,s.efforts,a.state
         FROM partner p LEFT JOIN partner_setting s ON s.partner_id=p.id
         LEFT JOIN partner_access a ON a.partner_id=p.id
         WHERE s.partner_id IS NULL OR s.deleted=0
         ORDER BY p.id",
    )?;
    let rows = stmt.query_map([], |r| {
        let revision: Option<i64> = r.get(6)?;
        let brand_text: Option<String> = r.get(7)?;
        let brand = match &brand_text {
            Some(name) => Some(
                serde_json::from_value::<ApiBrand>(serde_json::Value::String(name.clone()))
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
            ),
            None => None,
        };
        let models: Option<Vec<String>> = match r.get::<_, Option<String>>(9)? {
            Some(raw) => {
                Some(serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?)
            }
            None => None,
        };
        let efforts: Option<Vec<String>> = match r.get::<_, Option<String>>(10)? {
            Some(raw) => {
                Some(serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?)
            }
            None => None,
        };
        let custom = brand_text.is_some();
        let state = match r.get::<_, Option<String>>(11)?.as_deref() {
            None => PartnerAccess::Active,
            Some("paused") => PartnerAccess::Paused,
            Some("removed") => PartnerAccess::Removed,
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        Ok((
            state,
            Partner {
                id: r.get(0)?,
                name: r.get(1)?,
                provider: if custom {
                    brand_text.clone().unwrap_or_default()
                } else {
                    r.get(2)?
                },
                avatar: if custom {
                    brand_text.unwrap_or_default()
                } else {
                    r.get(3)?
                },
                model: r.get(4)?,
                effort: r.get(5)?,
                kind: revision.map(|_| PartnerKind::Api),
                brand,
                base_url: r.get(8)?,
                models,
                efforts,
                revision,
            },
        ))
    })?;
    let mut items = Vec::new();
    let mut inactive = Vec::new();
    for row in rows {
        let (state, partner) = row?;
        if matches!(state, PartnerAccess::Removed)
            && partner.kind.is_none()
            && crate::housemates::import_id(&partner.id)
        {
            continue;
        }
        if matches!(state, PartnerAccess::Active) {
            items.push(partner);
        } else {
            inactive.push(InactivePartner { partner, state });
        }
    }
    Ok(PartnerList {
        items,
        inactive: (!inactive.is_empty()).then_some(inactive),
        seq: seq(db)?,
    })
}
pub(crate) fn workspace_extra_dirs(row: &Row<'_>, index: usize) -> rusqlite::Result<Vec<String>> {
    let json: String = row.get(index)?;
    serde_json::from_str(&json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
    })
}

const CHANNEL_COLUMNS: &str = "SELECT c.id,c.team_id,c.kind,c.name,c.channel_seq,c.partner_id,t.workspace_dir,t.file_policy,t.responder,t.archived,t.revision,
    (SELECT MAX(revision) FROM team_delete_receipt WHERE team_id=c.team_id),t.workspace_extra_dirs FROM channel c JOIN team t ON t.id=c.team_id";
const DIRECT_CHANNEL_FILTER: &str = "AND (c.kind='team' OR EXISTS(SELECT 1 FROM active_member a WHERE a.team_id=c.team_id AND a.partner_id=c.partner_id))";

fn channel_rows(db: &Connection, filter: &str, team: Option<&str>) -> Result<Vec<Channel>> {
    let mut members = db.prepare(
        "SELECT a.partner_id,m.nickname,m.permission,m.permission_until FROM active_member a JOIN membership m ON m.team_id=a.team_id AND m.partner_id=a.partner_id WHERE a.team_id=? ORDER BY a.partner_id",
    )?;
    let sql = format!("{CHANNEL_COLUMNS} {filter} ORDER BY c.id");
    let mut stmt = db.prepare(&sql)?;
    let map = |r: &Row<'_>, members: &mut rusqlite::Statement<'_>| -> rusqlite::Result<Channel> {
        let team_id: String = r.get(1)?;
        let roster = members
            .query_map([&team_id], |m| {
                Ok(TeamMember {
                    partner_id: m.get(0)?,
                    nickname: m.get(1)?,
                    permission: m.get(2)?,
                    permission_until: m.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Channel {
            id: r.get(0)?,
            team_id,
            kind: if r.get::<_, String>(2)? == "team" {
                ChannelKind::Team
            } else {
                ChannelKind::Direct
            },
            name: r.get(3)?,
            channel_seq: r.get(4)?,
            member_ids: roster.iter().map(|m| m.partner_id.clone()).collect(),
            partner_id: r.get(5)?,
            members: Some(roster),
            workspace_dir: r.get(6)?,
            workspace_extra_dirs: workspace_extra_dirs(r, 12)?,
            file_policy: r.get(7)?,
            responder: match r.get::<_, String>(8)?.as_str() {
                "off" => TeamResponder::Off,
                "deepseek" => TeamResponder::Deepseek,
                "claude" => TeamResponder::Claude,
                "codex" => TeamResponder::Codex,
                "gemini" => TeamResponder::Gemini,
                _ => TeamResponder::Auto,
            },
            archived: r.get::<_, i64>(9)? != 0,
            revision: r.get(10)?,
            incarnation: r.get(11)?,
        })
    };
    let items = match team {
        Some(team) => stmt
            .query_map([team], |r| map(r, &mut members))?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        None => stmt
            .query_map([], |r| map(r, &mut members))?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(items)
}
/// Live teams and the direct channels of their active members. Archived teams are left out.
pub fn channels(db: &Connection) -> Result<ChannelList> {
    let items = channel_rows(
        db,
        &format!("WHERE t.archived=0 {DIRECT_CHANNEL_FILTER}"),
        None,
    )?;
    // This is a local history index, never a second list of live recipients.
    // No message body, draft, workspace or private thread is sent to a device.
    let mut archive = db.prepare_cached(
        "SELECT c.id,c.team_id,c.partner_id,COALESCE(NULLIF(trim(m.nickname),''),c.name),c.channel_seq
         FROM channel c JOIN team t ON t.id=c.team_id LEFT JOIN membership m ON m.team_id=c.team_id AND m.partner_id=c.partner_id
         WHERE c.kind='direct' AND c.channel_seq>0 AND t.archived=0
           AND NOT EXISTS(SELECT 1 FROM active_member a WHERE a.team_id=c.team_id AND a.partner_id=c.partner_id)
           AND EXISTS(SELECT 1 FROM message WHERE channel_id=c.id AND kind<>'goal_trigger')
         ORDER BY c.team_id,c.name,c.id",
    )?;
    let archived = archive
        .query_map([], |r| {
            Ok(ArchivedDirect {
                id: r.get(0)?,
                team_id: r.get(1)?,
                partner_id: r.get(2)?,
                name: r.get(3)?,
                channel_seq: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(ChannelList {
        items,
        seq: seq(db)?,
        archived_directs: (!archived.is_empty()).then_some(archived),
    })
}
/// Teams that were archived with PATCH /v1/teams/{id} archived:true (their team channel rows only).
pub fn archived_teams(db: &Connection) -> Result<ChannelList> {
    let items = channel_rows(db, "WHERE t.archived=1 AND c.kind='team'", None)?;
    Ok(ChannelList {
        items,
        seq: seq(db)?,
        archived_directs: None,
    })
}
/// Every listable channel of one team, archived or not (used to build TeamResult after a patch).
pub fn team_channels(db: &Connection, team: &str) -> Result<Vec<Channel>> {
    channel_rows(
        db,
        &format!("WHERE c.team_id=? {DIRECT_CHANNEL_FILTER}"),
        Some(team),
    )
}
/// Work submitted from a stale window must not restart a paused team.
/// History and the archive listing still use the full channel table.
pub(crate) fn require_live_channel(db: &Connection, channel: &str) -> Result<()> {
    db.query_row("SELECT 1 FROM live_channel WHERE id=?", [channel], |_| {
        Ok(())
    })
    .optional()?
    .ok_or(Error::Missing)
}
pub fn require_channel(db: &Connection, channel: &str) -> Result<()> {
    db.query_row("SELECT 1 FROM channel WHERE id=?", [channel], |_| Ok(()))
        .optional()?
        .ok_or(Error::Missing)
}
/// Truncates a quoted message text to `QUOTE_SCREEN_CHARS` characters (with an ellipsis when cut).
pub fn screen_quote(text: &str) -> String {
    let mut out = String::new();
    let mut truncated = false;
    for (index, ch) in text.chars().enumerate() {
        if index == QUOTE_SCREEN_CHARS {
            truncated = true;
            break;
        }
        out.push(ch);
    }
    if truncated {
        out.push('…');
    }
    out
}
/// Loads the attachments of a whole page of messages in one query (never per message).
fn attachments_for(
    db: &Connection,
    ids: &[String],
) -> rusqlite::Result<std::collections::HashMap<String, Vec<Attachment>>> {
    let mut map: std::collections::HashMap<String, Vec<Attachment>> =
        std::collections::HashMap::new();
    if ids.is_empty() {
        return Ok(map);
    }
    let marks = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT ma.message_id,a.id,a.name,a.mime,a.bytes,a.excerpt_chars
         FROM message_attachment ma JOIN attachment a ON a.id=ma.attachment_id
         WHERE ma.message_id IN ({marks}) ORDER BY ma.message_id, ma.position"
    );
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(ids.iter()), |r| {
        let mime: String = r.get(3)?;
        let chars: i64 = r.get(5)?;
        let kind = if mime.starts_with("image/") {
            AttachmentKind::Image
        } else {
            AttachmentKind::File
        };
        Ok((
            r.get::<_, String>(0)?,
            Attachment {
                id: r.get(1)?,
                name: r.get(2)?,
                mime,
                bytes: r.get(4)?,
                kind,
                text_chars: if chars > 0 { Some(chars) } else { None },
            },
        ))
    })?;
    for row in rows {
        let (message_id, attachment) = row?;
        map.entry(message_id).or_default().push(attachment);
    }
    Ok(map)
}

fn message(r: &Row<'_>) -> rusqlite::Result<Message> {
    let reply_to: Option<String> = r.get(10)?;
    let quote = match reply_to {
        Some(id) => match r.get::<_, Option<String>>(11)? {
            Some(author_id) => Some(MessageQuote {
                id,
                channel_seq: r.get(13)?,
                author_id,
                author_name: r.get(12)?,
                text: screen_quote(&r.get::<_, String>(14)?),
                excerpt: r.get(26)?,
            }),
            // The quoted row is gone (should not happen: forget never deletes rows).
            None => None,
        },
        None => None,
    };
    // Housemates keys and request IDs are identical on imported rows, including older databases.
    let id: String = r.get(0)?;
    let request_id: String = r.get(9)?;
    let recipients: Vec<String> = serde_json::from_str(&r.get::<_, String>(25)?)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(25, rusqlite::types::Type::Text, Box::new(e)))?;
    Ok(Message {
        recipient_ids: (!recipients.is_empty()).then_some(recipients),
        imported: (id == request_id && crate::housemates::import_id(&id)).then_some(true),
        id,
        channel_id: r.get(1)?,
        channel_seq: r.get(2)?,
        author_id: r.get(3)?,
        author_name: r.get(4)?,
        avatar: r.get(5)?,
        device_id: r.get(6)?,
        text: r.get(7)?,
        created_at: r.get(8)?,
        request_id,
        reply_to: quote,
        attachments: None,
        kind: r.get::<_, Option<String>>(15)?.filter(|k| k != "text"),
        // S160a (#16): only interrupted replies carry interrupted=true; all other messages omit it.
        interrupted: if r.get::<_, bool>(16)? {
            Some(true)
        } else {
            None
        },
        // S216 (#123 B2): cross-team snapshot, only present for kind='cross_team' messages.
        cross_team: match r.get::<_, Option<String>>(17)? {
            Some(source_team_id) => Some(CrossTeamInfo {
                source_team_id,
                source_team_name: r.get(18)?,
                source_partner_id: r.get(19)?,
                source_partner_name: r.get(20)?,
                target_partner_id: r.get(21)?,
            }),
            None => None,
        },
        // S223: peer dispatch metadata (recipient tag / auto-report tag / dispatch chain id).
        peer: {
            let peer_to = r.get::<_, Option<String>>(22)?;
            let peer_chain_id = r.get::<_, Option<String>>(23)?;
            let peer_report_to = r.get::<_, Option<String>>(24)?;
            if peer_to.is_none() && peer_chain_id.is_none() && peer_report_to.is_none() {
                None
            } else {
                let to = match &peer_to {
                    None => Vec::new(),
                    Some(s) if s == PEER_ALL => vec!["all".to_owned()],
                    Some(s) => vec![s.clone()],
                };
                Some(PeerInfo {
                    all: peer_to.as_deref() == Some(PEER_ALL),
                    to,
                    report_to: peer_report_to.into_iter().collect(),
                    chain_id: peer_chain_id.unwrap_or_default(),
                })
            }
        },
    })
}
pub fn messages(
    db: &Connection,
    channel: &str,
    before: Option<i64>,
    limit: i64,
) -> Result<MessagePage> {
    let before = before.unwrap_or(MAX_SAFE + 1);
    if before <= 0 || before > MAX_SAFE + 1 || !(1..=100).contains(&limit) {
        return Err(Error::Invalid);
    }
    require_channel(db, channel)?;
    let mut stmt = db.prepare_cached(&format!(
        "{MESSAGE_COLUMNS} WHERE m.channel_id=? AND m.channel_seq<?
        AND m.kind<>'goal_trigger'
        ORDER BY m.channel_seq DESC LIMIT ?"
    ))?;
    let mut items = stmt
        .query_map(params![channel, before, limit + 1], message)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next_before = if items.len() > limit as usize {
        items.pop();
        items.last().map(|m| m.channel_seq)
    } else {
        None
    };
    items.reverse();
    let ids: Vec<String> = items.iter().map(|m| m.id.clone()).collect();
    let mut attachments = attachments_for(db, &ids)?;
    for item in &mut items {
        if let Some(list) = attachments.remove(&item.id) {
            item.attachments = Some(list);
        }
    }
    Ok(MessagePage {
        items,
        next_before,
        seq: seq(db)?,
    })
}
pub fn draft(db: &Connection, channel: &str) -> Result<Draft> {
    db.query_row(
        "SELECT c.id,COALESCE(d.text,''),COALESCE(d.revision,0)
        FROM channel c LEFT JOIN draft d ON c.id=d.channel_id WHERE c.id=?",
        [channel],
        |r| {
            Ok(Draft {
                channel_id: r.get(0)?,
                text: r.get(1)?,
                revision: r.get(2)?,
            })
        },
    )
    .optional()?
    .ok_or(Error::Missing)
}
pub fn team_override(db: &Connection, team: &str, partner: &str) -> Result<TeamOverride> {
    db.query_row(
        "SELECT m.team_id,m.partner_id,o.model,o.effort,COALESCE(o.revision,0)
        FROM active_member m LEFT JOIN team_override o USING(team_id,partner_id)
        WHERE m.team_id=? AND m.partner_id=?",
        [team, partner],
        |r| {
            Ok(TeamOverride {
                team_id: r.get(0)?,
                partner_id: r.get(1)?,
                model: r.get(2)?,
                effort: r.get(3)?,
                revision: r.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or(Error::Missing)
}

/// A lost POST response is not a reason to dispatch again. Read the original
/// desktop receipt on the serialized DB worker, independent of history paging.
pub fn sent_message(db: &Connection, channel: &str, request: &str) -> Result<Option<Event>> {
    require_channel(db, channel)?;
    let seq: Option<i64> = db
        .query_row(
            "SELECT e.seq FROM event e JOIN message m ON m.id=e.entity_id
             WHERE e.request_id=?1 AND e.channel_id=?2 AND e.kind='messageCreated'
             AND m.request_id=?1 AND m.channel_id=?2 AND m.author_id='owner'
             AND m.device_id='desktop'",
            params![request, channel],
            |r| r.get(0),
        )
        .optional()?;
    seq.map(|n| events(db, n - 1, 1)?.items.pop().ok_or(Error::Storage))
        .transpose()
}

pub fn events(db: &Connection, after: i64, limit: i64) -> Result<EventPage> {
    let head = seq(db)?;
    if after < 0 || !(1..=BATCH).contains(&limit) {
        return Err(Error::Invalid);
    }
    if after > head {
        return Err(Error::Cursor);
    }
    let mut stmt=db.prepare_cached("SELECT id,seq,channel_id,channel_seq,kind,entity_id,
        partner_id,version,device_id,created_at,request_id FROM event WHERE seq>? ORDER BY seq LIMIT ?")?;
    let mut by_id = db.prepare_cached(&format!("{MESSAGE_COLUMNS} WHERE m.id=?"))?;
    let mut items: Vec<Event> = stmt
        .query_map(params![after, limit], |r| {
            let entity_id: String = r.get(5)?;
            let kind: EventKind = serde_json::from_value(serde_json::Value::String(r.get(4)?))
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            let body = if matches!(kind, EventKind::MessageCreated) {
                Some(by_id.query_row([&entity_id], message)?)
            } else {
                None
            };
            let activity = if matches!(kind, EventKind::ActivityChanged) {
                Some(crate::activity::read(db, r.get(1)?)?)
            } else {
                None
            };
            Ok(Event {
                id: r.get(0)?,
                seq: r.get(1)?,
                channel_id: r.get(2)?,
                channel_seq: r.get(3)?,
                kind,
                entity_id,
                partner_id: r.get(6)?,
                version: r.get(7)?,
                device_id: r.get(8)?,
                created_at: r.get(9)?,
                request_id: r.get(10)?,
                message: body,
                activity,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let ids: Vec<String> = items
        .iter()
        .filter_map(|e| e.message.as_ref().map(|m| m.id.clone()))
        .collect();
    let mut attachments = attachments_for(db, &ids)?;
    for event in &mut items {
        if let Some(message) = &mut event.message {
            if let Some(list) = attachments.remove(&message.id) {
                message.attachments = Some(list);
            }
        }
    }
    Ok(EventPage { items, seq: head })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_foreign_or_newer_schema_before_writes() {
        for sql in [
            "CREATE TABLE unrelated(x)",
            "PRAGMA application_id=42; PRAGMA user_version=1",
            "PRAGMA application_id=0x54454c4c; PRAGMA user_version=999",
        ] {
            let mut db = Connection::open_in_memory().unwrap();
            db.execute_batch(sql).unwrap();
            let error = migrate(&mut db, false).unwrap_err();
            assert_eq!(error.to_string(), "Unsupported database");
            assert!(db.prepare("SELECT * FROM workspace").is_err());
        }
    }

    #[test]
    fn screen_quote_truncates_at_character_boundary() {
        assert_eq!(screen_quote("短"), "短");
        let exact = "字".repeat(QUOTE_SCREEN_CHARS);
        assert_eq!(screen_quote(&exact), exact);
        let over = "字".repeat(QUOTE_SCREEN_CHARS + 5);
        let shown = screen_quote(&over);
        assert_eq!(shown, format!("{}…", "字".repeat(QUOTE_SCREEN_CHARS)));
        assert_eq!(shown.chars().count(), QUOTE_SCREEN_CHARS + 1);
        // Surrogate pairs / 4-byte characters count as one character each.
        let emoji = "😀".repeat(QUOTE_SCREEN_CHARS + 1);
        let shown = screen_quote(&emoji);
        assert_eq!(shown, format!("{}…", "😀".repeat(QUOTE_SCREEN_CHARS)));
    }

    #[test]
    fn upgrade_from_schema_9_adds_reply_to_and_keeps_existing_messages() {
        let dir = std::env::temp_dir().join(format!("tellurion-upgrade-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tellurion.sqlite");
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
            // Build a schema-9 database (migrations 001..009, before reply_to existed).
            for sql in &MIGRATIONS[..9] {
                old.execute_batch(sql).unwrap();
            }
            old.execute_batch(&format!(
                "PRAGMA application_id={APP_ID}; PRAGMA user_version=9;"
            ))
            .unwrap();
            old.execute_batch(
                "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
                 VALUES('m1','general',1,'r1','owner','You','','desktop','升级前的旧讯息',1);",
            )
            .unwrap();
            assert!(old.prepare("SELECT reply_to FROM message").is_err());
        }
        let mut db = Connection::open(&path).unwrap();
        migrate(&mut db, false).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA);
        let columns: Vec<String> = db
            .prepare("PRAGMA table_info(message)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(columns.iter().any(|c| c == "reply_to"));
        let index: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='idx_message_reply_to'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(index, 1);
        // Existing rows survive with no quote.
        let page = messages(&db, "general", None, 10).unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].text, "升级前的旧讯息");
        assert!(page.items[0].reply_to.is_none());
        // New rows can quote pre-upgrade rows and reads resolve the quote.
        db.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,reply_to)
             VALUES('m2','general',2,'r2','owner','You','','desktop','升级后引用',2,'m1')",
            [],
        )
        .unwrap();
        let page = messages(&db, "general", None, 10).unwrap();
        let quoted = page
            .items
            .iter()
            .find(|m| m.id == "m2")
            .unwrap()
            .reply_to
            .as_ref()
            .unwrap();
        assert_eq!(quoted.id, "m1");
        assert_eq!(quoted.text, "升级前的旧讯息");
        // The upgrade made a pre-migration backup next to the database.
        let backups: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("tellurion.sqlite.bak-v9-"))
            .collect();
        assert_eq!(backups.len(), 1);
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn upgrade_from_schema_10_adds_attachment_tables_and_keeps_existing_data() {
        let dir =
            std::env::temp_dir().join(format!("tellurion-upgrade11-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tellurion.sqlite");
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
            // Build a schema-10 database (migrations 001..010, before attachments existed).
            for sql in &MIGRATIONS[..10] {
                old.execute_batch(sql).unwrap();
            }
            old.execute_batch(&format!(
                "PRAGMA application_id={APP_ID}; PRAGMA user_version=10;"
            ))
            .unwrap();
            old.execute_batch(
                "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
                 VALUES('m1','general',1,'r1','owner','You','','desktop','升级前的旧讯息',1);",
            )
            .unwrap();
            assert!(old.prepare("SELECT 1 FROM attachment").is_err());
            assert!(old.prepare("SELECT 1 FROM message_attachment").is_err());
        }
        let mut db = Connection::open(&path).unwrap();
        migrate(&mut db, false).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA);
        let tables: Vec<String> = db
            .prepare(
                "SELECT name FROM sqlite_schema WHERE type='table'
                 AND name IN ('attachment','message_attachment') ORDER BY name",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            tables,
            vec!["attachment".to_string(), "message_attachment".to_string()]
        );
        let index: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='idx_message_attachment_att'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(index, 1);
        // Pre-upgrade messages survive with no attachments.
        let page = messages(&db, "general", None, 10).unwrap();
        assert_eq!(page.items.len(), 1);
        assert!(page.items[0].attachments.is_none());
        // After the upgrade, messages can bind attachments and reads resolve their metadata.
        db.execute(
            "INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
             VALUES('a1',?1,'note.txt','text/plain',5,'摘录',12,2)",
            [crate::storage::sha256_hex(b"hello")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
             VALUES('m2','general',2,'r2','owner','You','','desktop','',2)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO message_attachment(message_id,attachment_id,position) VALUES('m2','a1',0)",
            [],
        )
        .unwrap();
        let page = messages(&db, "general", None, 10).unwrap();
        assert!(
            page.items
                .iter()
                .find(|m| m.id == "m1")
                .unwrap()
                .attachments
                .is_none()
        );
        let with = page.items.iter().find(|m| m.id == "m2").unwrap();
        let list = with.attachments.as_ref().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "a1");
        assert_eq!(list[0].name, "note.txt");
        assert_eq!(list[0].mime, "text/plain");
        assert_eq!(list[0].bytes, 5);
        assert!(matches!(list[0].kind, AttachmentKind::File));
        assert_eq!(list[0].text_chars, Some(12));
        // The upgrade made a pre-migration backup next to the database.
        let backups: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("tellurion.sqlite.bak-v10-"))
            .collect();
        assert_eq!(backups.len(), 1);
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn upgrade_from_schema_14_adds_summary_schema_and_keeps_legacy_rows() {
        let dir =
            std::env::temp_dir().join(format!("tellurion-upgrade15-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tellurion.sqlite");
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
            // Build a schema-14 database (migrations 001..014, before summaries had columns).
            for sql in &MIGRATIONS[..14] {
                old.execute_batch(sql).unwrap();
            }
            old.execute_batch(&format!(
                "PRAGMA application_id={APP_ID}; PRAGMA user_version=14;"
            ))
            .unwrap();
            old.execute_batch(
                "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES('codex','desktop','openai','Codex','openai');
                 INSERT INTO membership(team_id,partner_id) VALUES('home','codex');
                 INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
                   VALUES('m1','general',1,'r1','owner','You','','desktop','升级前的旧讯息',1);
                 INSERT INTO recipient(message_id,partner_id) VALUES('m1','codex');
                 INSERT INTO run(id,message_id,partner_id,device_id,status,model,effort)
                   VALUES('run1','m1','codex','desktop','completed',NULL,NULL);
                 INSERT INTO round_summary(channel_id,round_id,version,body) VALUES('general','r0',1,'旧的总结');",
            )
            .unwrap();
            assert!(old.prepare("SELECT kind FROM message").is_err());
            assert!(old.prepare("SELECT 1 FROM summary_job").is_err());
        }
        let mut db = Connection::open(&path).unwrap();
        migrate(&mut db, false).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA);
        let columns: Vec<String> = db
            .prepare("PRAGMA table_info(round_summary)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for col in [
            "created_at",
            "author_partner_id",
            "message_id",
            "read_at",
            "range_start_seq",
            "range_end_seq",
        ] {
            assert!(columns.iter().any(|c| c == col), "missing column {col}");
        }
        let tables: Vec<String> = db
            .prepare(
                "SELECT name FROM sqlite_schema WHERE type='table'
                 AND name IN ('summary_job') ORDER BY name",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(tables, vec!["summary_job".to_string()]);
        let indexes: Vec<String> = db
            .prepare(
                "SELECT name FROM sqlite_schema WHERE type='index'
                 AND name IN ('round_summary_unread','summary_job_channel') ORDER BY name",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            indexes,
            vec![
                "round_summary_unread".to_string(),
                "summary_job_channel".to_string()
            ]
        );
        // Pre-upgrade rows keep working and are not shown as real summaries.
        let page = messages(&db, "general", None, 10).unwrap();
        assert_eq!(page.items.len(), 1);
        assert!(page.items[0].kind.is_none());
        let legacy: (Option<String>, Option<i64>, i64, i64, i64) = db
            .query_row(
                "SELECT message_id,read_at,created_at,range_start_seq,range_end_seq
                 FROM round_summary WHERE channel_id='general' AND round_id='r0'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(legacy, (None, None, 0, 0, 0));
        assert!(
            crate::collaboration_reads::summaries(&db, "general", 100)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&db, "general").unwrap(),
            0
        );
        let run_kind: String = db
            .query_row("SELECT kind FROM run WHERE id='run1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(run_kind, "reply");
        // New rows can carry the summary columns and kinds.
        db.execute_batch(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
               VALUES('m2','general',2,'r2','codex','Codex','openai','desktop','总结',2,'summary');
             INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
               VALUES('general','r1',1,'总结','2','codex','m2',NULL,1,1);",
        )
        .unwrap();
        let page = messages(&db, "general", None, 10).unwrap();
        assert_eq!(
            page.items
                .iter()
                .find(|m| m.id == "m2")
                .unwrap()
                .kind
                .as_deref(),
            Some("summary")
        );
        let rows = crate::collaboration_reads::summaries(&db, "general", 100).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].round_id, "r1");
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&db, "general").unwrap(),
            1
        );
        let backups: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("tellurion.sqlite.bak-v14-"))
            .collect();
        assert_eq!(backups.len(), 1);
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn demo_database_has_read_and_unread_summaries() {
        let dir = std::env::temp_dir().join(format!("tellurion-demo-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tellurion.sqlite");
        let mut db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        migrate(&mut db, true).unwrap();
        let demo_channel: String = db
            .query_row(
                "SELECT id FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let page = messages(&db, &demo_channel, None, 20).unwrap();
        let kinds: Vec<Option<&str>> = page.items.iter().map(|m| m.kind.as_deref()).collect();
        assert_eq!(kinds, vec![None, Some("summary"), None, Some("summary")]);
        let rows = crate::collaboration_reads::summaries(&db, &demo_channel, 100).unwrap();
        assert_eq!(rows.len(), 2);
        // Newest round first.
        assert_eq!(rows[0].round_id, "demo-r2");
        assert!(rows[0].read_at.is_none());
        assert_eq!(rows[0].message_id.as_deref(), Some("demo-m4"));
        assert_eq!(rows[0].author_partner_id.as_deref(), Some("codex"));
        assert_eq!(rows[0].range_start_seq, 3);
        assert_eq!(rows[0].range_end_seq, 3);
        assert_eq!(rows[1].round_id, "demo-r1");
        assert_eq!(rows[1].read_at, Some(1765000001500));
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&db, &demo_channel).unwrap(),
            1
        );
        // Demo team rooms stay empty as other tests expect.
        assert!(messages(&db, "lab", None, 20).unwrap().items.is_empty());
        assert!(messages(&db, "general", None, 20).unwrap().items.is_empty());
        assert_eq!(
            crate::collaboration_reads::unread_summaries(&db, "lab").unwrap(),
            0
        );
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
