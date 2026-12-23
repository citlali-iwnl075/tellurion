//! Internal, authenticated loopback routes. Only the desktop gateway grants phone writes.
use super::*;
#[path = "inbox.rs"]
pub(crate) mod inbox;
use crate::{
    activity, commands, dispatch, teams,
    wire::{ActivityPhase, SendMessage},
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Lane {
    channel_id: String,
    partner_id: String,
    name: String,
    version: String,
    run_id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    approvals: Vec<PhoneApproval>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PhoneApproval {
    id: String,
    operation: String,
    resource_version: String,
    summary_hash: String,
    expires_at: i64,
    hint: String,
}

// Only fixed labels go over the wire. Never transmit a substring of shell input,
// a filename or model-provided Markdown, even if it looks like a harmless path.
fn hint(kind: &str, summary: &str) -> &'static str {
    if kind == "file_edit" {
        return if summary.starts_with("**新增/覆写文件** ") {
            "write"
        } else if summary.starts_with("**修改文件** ") {
            "edit"
        } else {
            "files"
        };
    }
    if kind == "command" {
        let command = summary
            .strip_prefix("执行命令\n")
            .and_then(|s| s.split_once("\n\n工作目录："))
            // A multiline command may itself contain the display separator.
            // Never label an ambiguous preview as a specific command.
            .filter(|(_, rest)| !rest.contains("\n\n工作目录："))
            .map(|(line, _)| line);
        return match command {
            Some("git status" | "git status --short") => "git-status",
            Some("git diff" | "git diff --stat") => "git-diff",
            Some("npm test" | "cargo test") => "test",
            Some("npm run build" | "cargo build") => "build",
            _ => "command",
        };
    }
    "other"
}

fn pending(db: &Connection, run: &str, at: i64) -> Result<Vec<PhoneApproval>> {
    if run.is_empty() {
        return Ok(Vec::new());
    }
    let mut statement = db.prepare(
        "SELECT a.id,t.operation,a.resource_version,a.summary,a.expires_at FROM approval a
         JOIN tool_call t ON a.call_id=t.id JOIN run r ON t.run_id=r.id
         WHERE a.id=t.id AND t.run_id=?1 AND a.device_id='desktop' AND r.device_id=a.device_id
           AND t.operation IN ('command','file_edit','other') AND t.status='pending'
           AND r.status='running' AND a.expires_at>?2
           AND NOT EXISTS (SELECT 1 FROM decision d WHERE d.approval_id=a.id)
         ORDER BY a.expires_at,a.id LIMIT 32",
    )?;
    let mut rows = statement.query(params![run, at])?;
    let mut cards = Vec::new();
    while let Some(row) = rows.next()? {
        let operation: String = row.get(1)?;
        let summary: String = row.get(3)?;
        let summary_hash = hex_encode(&teams::fingerprint("approval", &(&operation, &summary))?);
        cards.push(PhoneApproval {
            id: row.get(0)?,
            hint: hint(&operation, &summary).into(),
            operation,
            resource_version: row.get(2)?,
            summary_hash,
            expires_at: row.get(4)?,
        });
    }
    Ok(cards)
}

fn decide(
    tx: &Transaction<'_>,
    current: &Lane,
    card: &PhoneApproval,
    device: &str,
    allowed: bool,
    at: i64,
    request: Option<(&str, &[u8])>,
) -> Result<()> {
    if card.expires_at <= at || !current.approvals.contains(card) {
        return Err(Error::Revision);
    }
    // Same unique decision row as the desktop. A phone is the decision actor,
    // never the desktop control identity. No desktop_* call can enter pending().
    if tx.execute(
        "INSERT INTO decision(approval_id,device_id,allowed,created_at)
          VALUES(?1,?2,?3,?4) ON CONFLICT(approval_id) DO NOTHING",
        params![card.id, device, allowed, at],
    )? != 1
    {
        return Err(Error::Revision);
    }
    if tx.execute(
        "UPDATE tool_call SET status=?1 WHERE id=?2 AND run_id=?3 AND status='pending'",
        params![
            if allowed { "approved" } else { "denied" },
            card.id,
            current.run_id
        ],
    )? != 1
    {
        return Err(Error::Revision);
    }
    commands::Change::Collaboration(&current.channel_id, &card.id)
        .append_from(tx, at, request, device)?;
    Ok(())
}

fn lane(db: &Connection, channel: &str, partner: &str) -> Result<Lane> {
    let (team, epoch): (String, i64) = db
        .query_row(
            "SELECT c.team_id,COALESCE((SELECT MAX(seq) FROM event WHERE kind='channelsChanged'
                AND channel_id IS NULL AND entity_id=c.team_id),0)
             FROM live_channel c JOIN active_member a ON a.team_id=c.team_id
         WHERE c.kind='team' AND c.id=? AND a.partner_id=?",
            [channel, partner],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    let name = commands::team_partner_name(db, &team, partner)?;
    let state = activity::lane(db, channel, partner)?;
    // A new run, a completion or a changed queue invalidates the view. Ignore
    // elapsed seconds and step labels so heartbeats do not make Stop unusable.
    let version = hex_encode(&teams::fingerprint(
        "lane",
        &(
            &team,
            channel,
            partner,
            &name,
            &state.run_id,
            &state.phase,
            state.busy_since,
            &state.queue,
            epoch,
        ),
    )?);
    let run_id = if matches!(state.phase, ActivityPhase::Running) {
        state.run_id.ok_or(Error::Revision)?
    } else {
        String::new()
    };
    Ok(Lane {
        approvals: pending(db, &run_id, now_ms())?,
        channel_id: channel.into(),
        partner_id: partner.into(),
        name,
        version,
        run_id,
    })
}

pub(crate) async fn lanes(State(app): State<App>) -> Result<Json<Vec<Lane>>> {
    app.db
        .call(|db| {
            let mut list = db.prepare(
                "SELECT c.id,a.partner_id FROM live_channel c JOIN active_member a
          ON c.team_id=a.team_id WHERE c.kind='team' ORDER BY c.id,a.partner_id LIMIT 512",
            )?;
            let mut out = Vec::new();
            let mut rows = list.query([])?;
            while let Some(row) = rows.next()? {
                out.push(lane(
                    db,
                    &row.get::<_, String>(0)?,
                    &row.get::<_, String>(1)?,
                )?);
            }
            Ok(Json(out))
        })
        .await
}

#[derive(Serialize)]
pub(crate) struct Member {
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Room {
    channel_id: String,
    version: String,
    members: Vec<Member>,
    task_count: i64,
    display: Vec<MemberDisplay>,
}

// Loopback only. Keep the optional read projection outside the signed roster
// digest. A new task must never invalidate a drafted chat message.
#[derive(Serialize)]
struct MemberDisplay {
    #[serde(skip_serializing_if = "Option::is_none")]
    permission: Option<String>,
    id: String,
    provider: String,
    model: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Directory {
    partners: Vec<Member>,
    create_version: String,
    teams: Vec<Room>,
}

// The directory is built and checked from the same source. Only the display
// fields cross the gateway. No workspace path, override or API endpoint leaves it.
fn roster(db: &Connection, channel: Option<&str>) -> Result<Room> {
    let team = match channel {
        Some(id) => Some(
            db.query_row(
                "SELECT c.team_id,c.name,COALESCE((SELECT MAX(seq) FROM event
             WHERE kind='channelsChanged' AND (channel_id=c.id OR (channel_id IS NULL AND entity_id=c.team_id))),0)
             FROM live_channel c WHERE c.kind='team' AND c.id=?",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or(Error::Revision)?,
        ),
        None => None,
    };
    let team_id = team.as_ref().map(|t| t.0.as_str());
    let mut query = db.prepare_cached(
        "SELECT p.id,COALESCE(NULLIF(TRIM(m.nickname),''),NULLIF(TRIM(p.name),''),p.id),
          p.model,p.effort,COALESCE(s.revision,0),COALESCE(o.revision,0),
          COALESCE((SELECT MAX(seq) FROM event WHERE kind='partnersChanged' AND partner_id=p.id),0),
          p.provider,COALESCE(NULLIF(TRIM(o.model),''),p.model),
          CASE WHEN (p.id IN ('claude','codex','deepseek') OR (p.id GLOB 'custom-*' AND s.deleted=0))
            AND t.workspace_dir IS NOT NULL THEN
            CASE WHEN m.permission_until <= ?2 THEN 'ask' ELSE COALESCE(m.permission,t.file_policy) END
          END
         FROM available_partner a JOIN partner p ON a.id=p.id
         LEFT JOIN partner_setting s ON s.partner_id=p.id
         LEFT JOIN team t ON t.id=?1
         LEFT JOIN membership m ON m.team_id=?1 AND m.partner_id=p.id
         LEFT JOIN team_override o ON o.team_id=?1 AND o.partner_id=p.id
         WHERE ?1 IS NULL OR EXISTS (SELECT 1 FROM active_member e WHERE e.team_id=?1 AND e.partner_id=p.id)
         ORDER BY p.id",
    )?;
    let mut rows = query.query(params![team_id, crate::dispatch::now(db)?])?;
    let mut members = Vec::new();
    let mut display = Vec::new();
    let mut revisions = Vec::new();
    while let Some(row) = rows.next()? {
        members.push(Member {
            id: row.get(0)?,
            name: row.get(1)?,
        });
        if channel.is_some() {
            display.push(MemberDisplay {
                id: row.get(0)?,
                provider: row.get(7)?,
                model: row.get(8)?,
                permission: row.get(9)?,
            });
        }
        revisions.push((
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
        ));
    }
    let version = hex_encode(&teams::fingerprint(
        "phone-roster",
        &(channel, team, &members, revisions),
    )?);
    Ok(Room {
        channel_id: channel.unwrap_or_default().into(),
        version,
        members,
        display,
        task_count: 0,
    })
}

pub(crate) async fn compose(State(app): State<App>) -> Result<Json<Directory>> {
    app.db
        .call(|db| {
            let directory = roster(db, None)?;
            let mut teams = Vec::new();
            let mut stmt = db.prepare(
                "SELECT c.id,(SELECT COUNT(*) FROM task t WHERE t.channel_id=c.id)
                            FROM live_channel c WHERE c.kind='team' ORDER BY c.id",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let mut team = roster(db, Some(&row.get::<_, String>(0)?))?;
                team.task_count = row.get(1)?;
                teams.push(team);
            }
            Ok(Json(Directory {
                partners: directory.members,
                create_version: directory.version,
                teams,
            }))
        })
        .await
}

fn post(
    tx: &Transaction<'_>,
    cmd: &Command,
    ids: &[String],
    dispatch: bool,
    key: &str,
    digest: &[u8],
    root: &std::path::Path,
    staged: Option<&mut crate::storage::PhoneBlob>,
) -> Result<()> {
    let create = cmd.action == "create";
    let current = roster(tx, if create { None } else { Some(&cmd.channel_id) })?;
    if current.version != cmd.version
        || ids
            .iter()
            .any(|id| !current.members.iter().any(|m| &m.id == id))
    {
        return Err(Error::Revision);
    }
    if create {
        let edit = teams::Edit::Create(crate::wire::CreateTeam {
            request_id: key.into(),
            name: None,
            member_ids: ids.to_vec(),
            nicknames: None,
            first_message: Some(crate::wire::FirstMessage {
                text: cmd.text.clone(),
                draft_revision: None,
                recipient_ids: Some(ids.to_vec()),
            }),
        });
        teams::edit_tx(tx, &edit, key, digest, &cmd.device_id, dispatch)?;
    } else {
        let attachments = if let Some(u) = &cmd.upload {
            let (id, mime) = u.metadata(cmd)?;
            let bound: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM attachment WHERE id=?)",
                [&id],
                |r| r.get(0),
            )?;
            if bound {
                return Err(Error::Revision);
            }
            staged.ok_or(Error::Invalid)?.publish()?;
            tx.execute("INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
                        VALUES(?,?,?,?,?,NULL,0,?)",params![id,u.sha256,u.name,mime,u.bytes,dispatch::now(tx)?])?;
            Some(vec![id])
        } else {
            None
        };
        commands::send_tx_from(
            tx,
            &cmd.channel_id,
            &SendMessage {
                request_id: key.into(),
                text: cmd.text.clone(),
                recipient_ids: Some(ids.to_vec()),
                attachments,
                reply_to_id: None,
                draft_revision: None,
                reply_excerpt: None,
                injected_ids: None,
                note: (!dispatch).then_some(true),
            },
            dispatch::now(tx)?,
            Some((key, digest)),
            Some(root),
            &cmd.device_id,
        )?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    token: String,
    name: String,
    bytes: u64,
    sha256: String,
    expires_at: i64,
}

impl Upload {
    fn metadata(&self, cmd: &Command) -> Result<(String, &'static str)> {
        use crate::storage;
        let ext = self
            .name
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if cmd.action != "chat"
            || !storage::is_sha256(&self.token)
            || !storage::is_sha256(&self.sha256)
            || !(1..=storage::MAX_PHONE_BYTES as u64).contains(&self.bytes)
            || self.name.len() > 240
            || self.name.encode_utf16().count() > 160
            || storage::sanitize_name(&self.name).as_ref() != Some(&self.name)
            || self.name.starts_with(['.', '~'])
            || self.name.contains([':', '*', '?', '"', '<', '>', '|'])
            || !matches!(
                ext.as_str(),
                "txt"
                    | "md"
                    | "csv"
                    | "json"
                    | "png"
                    | "jpg"
                    | "jpeg"
                    | "webp"
                    | "gif"
                    | "pdf"
                    | "docx"
                    | "xlsx"
                    | "pptx"
                    | "mp4"
                    | "mov"
                    | "m4v"
                    | "webm"
            )
        {
            return Err(Error::Invalid);
        }
        // Mobile PDFs are opaque downloadable attachments. Never enable PDF
        // extraction or expand the desktop picker / in-memory preview allowlist.
        let mime = if ext == "pdf" {
            "application/pdf"
        } else {
            storage::mime_for(&self.name).ok_or(Error::Invalid)?
        };
        let hash = Sha256::digest(self.token.as_bytes());
        let id = Uuid::from_slice(&hash[..16]).map_err(|_| Error::Invalid)?;
        Ok((format!("att-{id}"), mime))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Command {
    device_id: String,
    generation: u64,
    nonce: String,
    signature: String,
    expires_at: i64,
    request_id: String,
    channel_id: String,
    partner_id: String,
    version: String,
    action: String,
    run_id: String,
    text: String,
    approval: Option<PhoneApproval>,
    recipient_ids: Option<Vec<String>>,
    dispatch: Option<bool>,
    upload: Option<Upload>,
    card: Option<inbox::Reference>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    request_id: String,
    duplicate: bool,
}

fn apply(
    db: &mut Connection,
    pairing: &Pairing,
    cmd: Command,
    root: &std::path::Path,
    mut staged: Option<crate::storage::PhoneBlob>,
) -> Result<Receipt> {
    let posting = matches!(cmd.action.as_str(), "create" | "chat");
    let handling = inbox::validate(&cmd)?;
    if Uuid::parse_str(&cmd.request_id)
        .map(|u| u.to_string())
        .ok()
        .as_ref()
        != Some(&cmd.request_id)
        || !is_lower_hex(&cmd.version, 32)
        || cmd.text.len() > 768
        || (cmd.upload.is_some() && cmd.action != "chat")
        || (!posting
            && !handling
            && !matches!(cmd.action.as_str(), "send" | "stop" | "allow" | "deny"))
        || posting != cmd.recipient_ids.is_some()
        || posting != cmd.dispatch.is_some()
        || (posting
            && (!cmd.partner_id.is_empty()
                || !cmd.run_id.is_empty()
                || (cmd.text.trim().is_empty() && !(cmd.upload.is_some() && cmd.text.is_empty()))
                || (cmd.action == "create") != cmd.channel_id.is_empty()))
        || cmd.recipient_ids.as_ref().is_some_and(|ids| {
            !(1..=12).contains(&ids.len())
                || ids
                    .iter()
                    .enumerate()
                    .any(|(i, id)| id.is_empty() || id.len() > 128 || ids[..i].contains(id))
        })
        || (matches!(cmd.action.as_str(), "allow" | "deny") != cmd.approval.is_some())
        || (cmd.approval.is_some() && (!cmd.text.is_empty() || cmd.run_id.is_empty()))
        || (cmd.action == "send" && cmd.text.trim().is_empty())
        || (cmd.action == "stop" && (!cmd.text.is_empty() || cmd.run_id.is_empty()))
    {
        return Err(Error::Invalid);
    }
    let key = format!("phone-{}", cmd.request_id);
    // Stable across a new proof for the same intent. The envelope below is not.
    let intent = (
        &cmd.device_id,
        cmd.generation,
        &cmd.request_id,
        &cmd.channel_id,
        &cmd.partner_id,
        &cmd.version,
        &cmd.action,
        &cmd.run_id,
        &cmd.text,
    );
    let digest = if let Some(card) = &cmd.card {
        teams::fingerprint(&key, &(intent, &card.room, &card.id))?
    } else if let Some(a) = &cmd.approval {
        teams::fingerprint(
            &key,
            &(
                intent,
                &a.id,
                &a.operation,
                &a.resource_version,
                &a.summary_hash,
                a.expires_at,
                &a.hint,
            ),
        )?
    } else if let (Some(ids), Some(dispatch)) = (&cmd.recipient_ids, cmd.dispatch) {
        if let Some(u) = &cmd.upload {
            u.metadata(&cmd)?;
            teams::fingerprint(
                &key,
                &(
                    intent,
                    ids,
                    dispatch,
                    &u.token,
                    &u.name,
                    u.bytes,
                    &u.sha256,
                    u.expires_at,
                ),
            )?
        } else {
            teams::fingerprint(&key, &(intent, ids, dispatch))?
        }
    } else {
        teams::fingerprint(&key, &intent)?
    };
    let message = format!(
        "Tellurion/phone-write/v1\n{}\n{}\n{}",
        cmd.nonce,
        cmd.expires_at,
        hex_encode(&digest)
    );
    let tx = db.transaction()?;
    verify_once(
        &tx,
        pairing,
        &ProveBody {
            device_id: cmd.device_id.clone(),
            generation: cmd.generation,
            nonce: cmd.nonce.clone(),
            signature: cmd.signature.clone(),
        },
        &message,
    )?;
    let at = now_ms();
    if cmd.expires_at <= at || cmd.expires_at > at.saturating_add(CHALLENGE_TTL_MS) {
        return Err(Error::Unauthorized);
    }
    let duplicate = teams::previous(&tx, &key, &digest)?.is_some();
    if !duplicate
        && cmd
            .upload
            .as_ref()
            .is_some_and(|u| u.expires_at <= at || u.expires_at > at.saturating_add(20 * 60_000))
    {
        return Err(Error::Revision);
    }
    if !duplicate && handling {
        inbox::apply_tx(&tx, &cmd, (&key, &digest))?;
    } else if !duplicate && posting {
        post(
            &tx,
            &cmd,
            cmd.recipient_ids.as_deref().ok_or(Error::Invalid)?,
            cmd.dispatch.ok_or(Error::Invalid)?,
            &key,
            &digest,
            root,
            staged.as_mut(),
        )?;
    } else if !duplicate {
        let current = lane(&tx, &cmd.channel_id, &cmd.partner_id)?;
        if current.version != cmd.version || current.run_id != cmd.run_id {
            return Err(Error::Revision);
        }
        let request = Some((key.as_str(), digest.as_slice()));
        let now = dispatch::now(&tx)?;
        if let Some(card) = &cmd.approval {
            decide(
                &tx,
                &current,
                card,
                &cmd.device_id,
                cmd.action == "allow",
                now,
                request,
            )?;
        } else if cmd.action == "send" {
            commands::send_tx_from(
                &tx,
                &cmd.channel_id,
                &SendMessage {
                    request_id: key.clone(),
                    text: cmd.text,
                    recipient_ids: Some(vec![cmd.partner_id]),
                    attachments: None,
                    reply_to_id: None,
                    draft_revision: None,
                    reply_excerpt: None,
                    injected_ids: None,
                    note: None,
                },
                now,
                request,
                None,
                &cmd.device_id,
            )?;
        } else {
            dispatch::interrupt_tx(&tx, &cmd.run_id)?;
            // Keep the existing activity event immutable. This notification records
            // the responsible device and a unique receipt in the same transaction.
            commands::Change::Collaboration(&cmd.channel_id, &cmd.run_id).append_from(
                &tx,
                dispatch::now(&tx)?,
                request,
                &cmd.device_id,
            )?;
        }
    }
    if cmd
        .approval
        .as_ref()
        .is_some_and(|card| now_ms() >= card.expires_at)
    {
        return Err(Error::Revision);
    }
    if now_ms() >= cmd.expires_at
        || (!duplicate
            && cmd
                .upload
                .as_ref()
                .is_some_and(|u| now_ms() >= u.expires_at))
    {
        return Err(Error::Unauthorized);
    }
    tx.commit()?;
    if let Some(stage) = &mut staged {
        stage.committed();
    }
    Ok(Receipt {
        request_id: cmd.request_id,
        duplicate,
    })
}

pub(crate) async fn write(State(app): State<App>, body: Body<Command>) -> Result<Json<Receipt>> {
    let cmd = parse(body)?;
    let root = app.db.attachments().to_path_buf();
    let staged = if let Some(u) = &cmd.upload {
        u.metadata(&cmd)?;
        let key = hex_encode(&teams::fingerprint(
            "phone-part",
            &(
                &cmd.device_id,
                cmd.generation,
                &cmd.channel_id,
                &cmd.version,
                &u.name,
                u.bytes,
                &u.token,
            ),
        )?);
        let blobs = root.clone();
        let sha = u.sha256.clone();
        let size = u.bytes;
        // Missing staging file can also be a retry after a lost ACK. Only a committed
        // receipt for the identical signed intent may succeed without the file.
        tokio::task::spawn_blocking(move || crate::storage::prepare_phone(&blobs, &key, &sha, size))
            .await
            .map_err(|_| Error::Storage)?
            .ok()
    } else {
        None
    };
    app.db
        .mutate(move |db| apply(db, &app.pairing, cmd, &root, staged))
        .await
        .map(Json)
}
