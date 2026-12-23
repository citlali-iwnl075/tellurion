use crate::{
    Error, Result,
    commands::Change,
    nicknames, teams,
    wire::{ImportDelta, ImportMemberPolicy, ImportTeam},
};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

struct Member {
    id: String,
    name: String,
    nickname: Option<String>,
    direct: String,
    conversation: String,
    avatar: String,
}

// Resolve by runtime, never by a user-editable nickname. Aionrs hosted
// multiple providers, so only an identifiable model selects DeepSeek.
fn identity(backend: &str, model: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match backend.trim().to_ascii_lowercase().as_str() {
        "claude" => Some(("claude", "anthropic", "Claude")),
        "codex" => Some(("codex", "openai", "Codex")),
        "antigravity" | "gemini" => Some(("gemini", "google", "Gemini")),
        "deepseek" => Some(("deepseek", "deepseek", "DeepSeek")),
        "aionrs" => {
            let model = model.trim().to_ascii_lowercase();
            (model == "deepseek" || model.starts_with("deepseek-"))
                .then_some(("deepseek", "deepseek", "DeepSeek"))
        }
        _ => None,
    }
}

struct Entry {
    key: String,
    channel: String,
    author: String,
    name: String,
    avatar: String,
    device: &'static str,
    text: String,
    time: i64,
    recipients: Vec<String>,
}

pub(super) struct Team<'a> {
    src: &'a Connection,
    dest: &'a Connection,
    batch: &'a str,
    namespace: &'a str,
    old: String,
    id: String,
    room: String,
    name: String,
    workspace: Option<String>,
    members: HashMap<String, Member>,
}

fn stable(namespace: &str, team: &str, kind: &str, key: &str) -> String {
    let mut hash = Sha256::new();
    for part in [namespace, team, kind, key] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    format!("hm-{:x}", hash.finalize())
}

pub(super) fn team_id(namespace: &str, old: &str) -> String {
    stable(namespace, old, "team", "")
}

impl<'a> Team<'a> {
    pub(super) fn new(
        src: &'a Connection,
        dest: &'a Connection,
        batch: &'a str,
        namespace: &'a str,
        old: String,
        name: String,
        workspace: Option<String>,
    ) -> Self {
        let id = team_id(namespace, &old);
        let room = stable(namespace, &old, "room", "");
        Self {
            src,
            dest,
            batch,
            namespace,
            old,
            id,
            room,
            name,
            // Old workspaces are plain data; malformed paths are dropped and never fail the import.
            workspace: teams::clean_workspace_dir(workspace.as_deref())
                .ok()
                .flatten(),
            members: HashMap::new(),
        }
    }
    fn key(&self, kind: &str, key: &str) -> String {
        stable(self.namespace, &self.old, kind, key)
    }
    fn source_key(&self, old: &str) -> String {
        format!("{}:{}:{}", self.old.len(), self.old, old)
    }
    fn map(&self, kind: &str, old: &str, id: &str) -> Result<bool> {
        self.map_version(kind, old, id, 1)
    }

    fn map_version(&self, kind: &str, old: &str, id: &str, version: i64) -> Result<bool> {
        let mut q = self.dest.prepare_cached(
            "INSERT INTO legacy_map(batch_id,source_id,kind,old_id,new_id,imported_version)
            VALUES(?,?,?,?,?,?) ON CONFLICT(source_id,kind,old_id) DO NOTHING",
        )?;
        Ok(q.execute(params![
            self.batch,
            self.namespace,
            kind,
            self.source_key(old),
            id,
            version
        ])? == 1)
    }

    pub(super) fn copy(
        mut self,
        now: i64,
        policy: Option<&ImportMemberPolicy>,
    ) -> Result<ImportTeam> {
        let before = self.dest.total_changes();
        let new_team = self.map("team", &self.old, &self.id)?;
        if new_team {
            self.dest.execute(
                "INSERT INTO team(id,device_id,name,workspace_dir) VALUES(?,'desktop',?,?)",
                params![self.id, self.name, self.workspace],
            )?;
            self.dest.execute(
                "INSERT INTO channel(id,team_id,name,kind) VALUES(?,?,?,'team')",
                params![self.room, self.id, self.name],
            )?;
        }
        // Once a team exists here, its roster belongs to the local user.
        // Older clients that sent no policy retain the original import behavior.
        let match_available = policy.map(|p| new_team && matches!(p, ImportMemberPolicy::Match));
        self.members(match_available)?;
        let mut report = ImportTeam {
            team_id: self.id.clone(),
            channel_id: self.room.clone(),
            name: self.name.clone(),
            messages: 0,
            added: 0,
            room_sends: 0,
            phone_sends: 0,
            mailbox: 0,
            tasks: 0,
            cards: 0,
            delta: None,
        };
        self.history(&mut report)?;
        let mut delta = ImportDelta {
            changed: false,
            new_team,
            tasks: 0,
            cards: 0,
            mailbox: 0,
        };
        self.extras(&mut report, &mut delta)?;
        // A new team, task, inbox card or private note can arrive with no new chat messages.
        // Use the same per-team transaction delta for the preview, result and change event.
        delta.changed = self.dest.total_changes() > before;
        if delta.changed {
            Change::Imported(&self.room, &self.id).append(self.dest, now, None)?;
        }
        report.delta = Some(delta);
        Ok(report)
    }

    fn resolve_partner(
        &self,
        slot: &str,
        name: &str,
        backend: &str,
        model: &str,
        match_available: Option<bool>,
    ) -> Result<String> {
        // Reimports must preserve an existing private thread, including those
        // imported by versions which always used a per-slot identity.
        let existing: Option<String> = self
            .dest
            .query_row(
                "SELECT new_id FROM legacy_map WHERE source_id=? AND kind='partner' AND old_id=?",
                params![self.namespace, self.source_key(slot)],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = existing {
            return Ok(id);
        }
        let candidate = identity(backend, model);
        let mut id = self.key("partner", slot);
        let mut display = name;
        let mut provider = "legacy";
        if let Some((canonical, expected, label)) = candidate {
            provider = expected;
            // One direct thread per (team, partner). Never collapse two slots
            // in a team or reuse an ID already owned by another provider.
            // A selected policy must not register a provider from old history.
            let available: bool = self.dest.query_row(
                "SELECT NOT EXISTS (SELECT 1 FROM membership WHERE team_id=?1 AND partner_id=?2)
                    AND NOT EXISTS (SELECT 1 FROM partner WHERE id=?2 AND provider<>?3)
                    AND (?4 OR EXISTS(SELECT 1 FROM partner WHERE id=?2))",
                params![self.id, canonical, expected, match_available.is_none()],
                |r| r.get(0),
            )?;
            if available {
                id = canonical.to_owned();
                display = label;
            }
        }
        // A user-given member name that differs from the resolved partner name is kept as the
        // membership nickname (same 1..40 character rule as `nicknames::set`); otherwise the
        // partner name already shows the same text.
        let nickname = match nicknames::clean(name) {
            Ok(clean) if clean != display => Some(clean),
            _ => None,
        };
        self.dest.execute(
            "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES(?,'desktop',?,?,?)
             ON CONFLICT(id) DO NOTHING",
            params![id, provider, display, provider],
        )?;
        self.dest.execute(
            "INSERT INTO membership(team_id,partner_id,nickname) VALUES(?,?,?)",
            params![self.id, id, nickname],
        )?;
        self.map("partner", slot, &id)?;
        // Keep independent author and private-thread IDs without making
        // duplicate or unrecognized historical seats dispatchable.
        if super::import_id(&id) {
            self.dest.execute(
                "INSERT OR IGNORE INTO partner_access(partner_id,state) VALUES(?,'removed')",
                [&id],
            )?;
        }
        if let Some(allow) = match_available {
            // Apply only to this new mapping. Replays return early above, so
            // subsequent edits to this team's membership can never be undone.
            self.dest.execute(
                "INSERT OR IGNORE INTO hidden_member(team_id,partner_id)
                 SELECT ?1,?2 WHERE NOT ?3 OR NOT EXISTS(SELECT 1 FROM available_partner WHERE id=?2)",
                params![self.id, id, allow],
            )?;
        }
        Ok(id)
    }

    fn members(&mut self, match_available: Option<bool>) -> Result<()> {
        let mut stmt=self.src.prepare_cached("SELECT a.value->>'slot_id',a.value->>'name',
            a.value->>'conversation_id',a.value->>'backend',c.user_id=t.user_id,
            CASE WHEN json_type(a.value,'$.model')='text' THEN a.value->>'model' ELSE '' END,
            CASE WHEN json_type(a.value,'$.nickname')='text' THEN a.value->>'nickname' END
            FROM teams t,json_each(t.agents) a LEFT JOIN conversations c ON c.id=(a.value->>'conversation_id')
            WHERE t.id=? AND json_type(t.agents)='array' ORDER BY a.key")?;
        let mut rows = stmt.query([&self.old])?;
        let mut seen = HashSet::new();
        while let Some(r) = rows.next()? {
            let slot: String = r.get(0)?;
            let name: String = r.get(1)?;
            let conversation: String = r.get(2)?;
            let backend = r.get::<_, Option<String>>(3)?.unwrap_or_default();
            if r.get::<_, Option<bool>>(4)? != Some(true)
                || !seen.insert(conversation.clone())
                || self.members.contains_key(&slot)
            {
                return Err(Error::Invalid);
            }
            // The optional old room nickname is descriptive only. It must never
            // choose a provider, register a seat or overwrite a local membership.
            let nickname = r
                .get::<_, Option<String>>(6)?
                .and_then(|v| nicknames::clean(&v).ok())
                .filter(|v| {
                    v != &name && v.chars().count() <= 12 && !v.contains(['\u{2028}', '\u{2029}'])
                });
            let id = self.resolve_partner(
                &slot,
                &name,
                &backend,
                &r.get::<_, String>(5)?,
                match_available,
            )?;
            let (avatar, display): (String, String) =
                self.dest
                    .query_row("SELECT avatar,name FROM partner WHERE id=?", [&id], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?;
            let direct = self.key("direct", &conversation);
            if self.map("direct", &conversation, &direct)? {
                self.dest.execute(
                    "INSERT INTO channel(id,team_id,name,kind,partner_id) VALUES(?,?,?,'direct',?)",
                    params![direct, self.id, display, id],
                )?;
            }
            self.members.insert(
                slot,
                Member {
                    id,
                    name,
                    nickname,
                    direct,
                    conversation,
                    avatar,
                },
            );
        }
        Ok(())
    }

    fn partner(&self, slot: &str) -> Option<&str> {
        self.members.get(slot).map(|m| m.id.as_str())
    }

    // A v1 import kept only the raw seat name. Repair that exact attribution once, in
    // the import transaction. Never infer an author from a label, or edit a live reply.
    fn repair_author(&self, id: &str, entry: &Entry, nickname: &str) -> Result<()> {
        let mut mark = self.dest.prepare_cached(
            "UPDATE legacy_map SET imported_version=2
             WHERE source_id=?1 AND kind='message' AND old_id=?2 AND new_id=?3 AND imported_version=1
               AND EXISTS(SELECT 1 FROM message WHERE id=?3 AND request_id=?3
                 AND channel_id=?4 AND author_id=?5 AND author_name=?6
                 AND created_at=?7 AND text=?8 AND avatar=?9)",
        )?;
        if mark.execute(params![
            self.namespace,
            self.source_key(&entry.key),
            id,
            entry.channel,
            entry.author,
            entry.name,
            entry.time,
            entry.text,
            entry.avatar
        ])? == 1
        {
            self.dest
                .prepare_cached("UPDATE message SET author_name=? WHERE id=?")?
                .execute(params![nickname, id])?;
        }
        Ok(())
    }

    fn history(&self, report: &mut ImportTeam) -> Result<()> {
        let mut entries = Vec::new();
        let mut sends = HashMap::new();
        let mut room = self.src.prepare_cached(
            "SELECT client_message_id,request_json->>'content',created_at,slot_ids
            FROM team_room_sends WHERE team_id=? ORDER BY created_at,id",
        )?;
        let mut rows = room.query([&self.old])?;
        while let Some(r) = rows.next()? {
            let client: String = r.get(0)?;
            if client.is_empty() || sends.insert(client.clone(), entries.len()).is_some() {
                return Err(Error::Invalid);
            }
            let phone = client.starts_with("room-");
            let slots: Vec<String> =
                serde_json::from_str(&r.get::<_, String>(3)?).map_err(|_| Error::Invalid)?;
            report.room_sends += 1;
            report.phone_sends += i64::from(phone);
            entries.push(Entry {
                key: format!("room:{client}"),
                channel: self.room.clone(),
                author: "owner".into(),
                name: "You".into(),
                avatar: "owner".into(),
                device: if phone { "phone" } else { "desktop" },
                text: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                time: r.get(2)?,
                recipients: slots
                    .iter()
                    .filter_map(|s| self.partner(s).map(str::to_owned))
                    .collect(),
            });
        }
        let mut stmt=self.src.prepare_cached("SELECT id,position,content->>'content',created_at,
            content->>'$.room.client_message_id',coalesce(content->>'teammate_message',0),
            content->>'sender_conversation_id',content->>'sender_name'
            FROM messages WHERE conversation_id=? AND type='text' AND hidden=0 ORDER BY created_at,id")?;
        for member in self.members.values() {
            let mut rows = stmt.query([&member.conversation])?;
            while let Some(r) = rows.next()? {
                let text: String = r.get(2)?;
                if let Some(client) = r.get::<_, Option<String>>(4)? {
                    let index = *sends.get(&client).ok_or(Error::Invalid)?;
                    // File-only requests may have an empty body but a visible delivery caption.
                    if entries[index].text.is_empty() {
                        entries[index].text = text;
                    }
                    continue;
                }
                let teammate: bool = r.get(5)?;
                let right = r.get::<_, String>(1)? == "right";
                let (author, name, avatar) = if right {
                    ("owner".into(), "You".into(), "owner".into())
                } else if teammate {
                    let sender = r.get::<_, Option<String>>(6)?.unwrap_or_default();
                    self.members
                        .values()
                        .find(|m| m.conversation == sender)
                        .map(|m| (m.id.clone(), m.name.clone(), m.avatar.clone()))
                        .unwrap_or((
                            self.key("unknown", &sender),
                            r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                            "legacy".into(),
                        ))
                } else {
                    (
                        member.id.clone(),
                        member.name.clone(),
                        member.avatar.clone(),
                    )
                };
                // A forwarded mailbox item is not a public reply by the receiving agent.
                let channel = if teammate || right {
                    member.direct.clone()
                } else {
                    self.room.clone()
                };
                entries.push(Entry {
                    key: format!("text:{}", r.get::<_, String>(0)?),
                    channel,
                    author,
                    name,
                    avatar,
                    device: "desktop",
                    text,
                    time: r.get(3)?,
                    recipients: if right {
                        vec![member.id.clone()]
                    } else {
                        vec![]
                    },
                });
            }
        }
        entries.sort_by(|a, b| (a.time, &a.key).cmp(&(b.time, &b.key)));
        report.messages = entries.len() as i64;
        let mut next = self.dest.prepare_cached(
            "UPDATE channel SET channel_seq=channel_seq+1 WHERE id=? RETURNING channel_seq",
        )?;
        let mut insert = self.dest.prepare_cached(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,
            author_name,avatar,device_id,text,created_at) VALUES(?1,?2,?3,?1,?4,?5,?6,?7,?8,?9)",
        )?;
        // Use the same per-seat display name for room replies and forwarded private
        // messages. Future team edits never change the historical attribution.
        let nicknames: HashMap<_, _> = self
            .members
            .values()
            .filter_map(|m| m.nickname.as_deref().map(|name| (m.id.as_str(), name)))
            .collect();
        for e in entries {
            let id = self.key("message", &e.key);
            let nickname = nicknames.get(e.author.as_str()).copied();
            let version = if nickname.is_some() { 2 } else { 1 };
            if !self.map_version("message", &e.key, &id, version)? {
                if let Some(nick) = nickname {
                    self.repair_author(&id, &e, nick)?;
                }
                continue;
            }
            let seq: i64 = next.query_row([&e.channel], |r| r.get(0))?;
            insert.execute(params![
                id,
                e.channel,
                seq,
                e.author,
                nickname.unwrap_or(&e.name),
                e.avatar,
                e.device,
                e.text,
                e.time
            ])?;
            for partner in e.recipients {
                self.dest.execute(
                    "INSERT INTO recipient VALUES(?,?) ON CONFLICT DO NOTHING",
                    params![id, partner],
                )?;
            }
            report.added += 1;
        }
        Ok(())
    }

    fn extras(&self, report: &mut ImportTeam, delta: &mut ImportDelta) -> Result<()> {
        let mut stmt = self.src.prepare_cached(
            "SELECT id,from_agent_id,to_agent_id,content,delivery_kind,created_at
            FROM mailbox WHERE team_id=? AND type='message' AND from_agent_id!='user'
            AND coalesce(delivery_kind,'')!='system'",
        )?;
        let mut rows = stmt.query([&self.old])?;
        let mut insert = self
            .dest
            .prepare_cached("INSERT INTO imported_mail VALUES(?,?,?,?,?,?,?)")?;
        while let Some(r) = rows.next()? {
            report.mailbox += 1;
            let old: String = r.get(0)?;
            let id = self.key("mail", &old);
            if self.map("mail", &old, &id)? {
                delta.mailbox += 1;
                insert.execute(params![
                    id,
                    self.id,
                    self.partner(&r.get::<_, String>(1)?),
                    self.partner(&r.get::<_, String>(2)?),
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, i64>(5)?
                ])?;
            }
        }
        let mut stmt = self.src.prepare_cached(
            "SELECT id,subject,description,status,owner,blocked_by,created_at,updated_at
            FROM team_tasks WHERE team_id=?",
        )?;
        let mut rows = stmt.query([&self.old])?;
        while let Some(r) = rows.next()? {
            report.tasks += 1;
            let old: String = r.get(0)?;
            let id = self.key("task", &old);
            if self.map("task", &old, &id)? {
                delta.tasks += 1;
                let owner = r.get::<_, Option<String>>(4)?;
                let owner_id = owner.as_deref().and_then(|s| self.partner(s));
                let blocked: Vec<String> =
                    serde_json::from_str(&r.get::<_, String>(5)?).map_err(|_| Error::Invalid)?;
                let deps: Vec<_> = blocked.iter().map(|k| self.key("task", k)).collect();
                let deps_json = serde_json::to_string(&deps).map_err(|_| Error::Storage)?;
                let description = r.get::<_, Option<String>>(2)?;
                let created = r.get::<_, i64>(6)?;
                let updated = r.get::<_, i64>(7)?;
                self.dest.execute(
                    "INSERT INTO task(id,channel_id,title,status,device_id,description,blocked_by,owner_id,created_at,updated_at)
                    VALUES(?,?,?,?,'desktop',?,?,?,?,?)",
                    params![
                        id,
                        self.room,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(3)?,
                        description,
                        deps_json,
                        owner_id,
                        created,
                        updated
                    ],
                )?;
                self.dest.execute(
                    "INSERT INTO imported_task VALUES(?,?,?,?,?,?)",
                    params![id, description, owner_id, deps_json, created, updated],
                )?;
            }
        }
        let mut stmt = self.src.prepare_cached(
            "SELECT id,slot_id,kind,text,status,created_at FROM team_user_inbox
            WHERE team_id=? AND kind IN ('ask','summary','todo')",
        )?;
        let mut rows = stmt.query([&self.old])?;
        while let Some(r) = rows.next()? {
            report.cards += 1;
            let old: String = r.get(0)?;
            let id = self.key("card", &old);
            if self.map("card", &old, &id)? {
                delta.cards += 1;
                self.dest.execute(
                    "INSERT INTO imported_card VALUES(?,?,?,?,?,?,?)",
                    params![
                        id,
                        self.room,
                        self.partner(&r.get::<_, String>(1)?),
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)?
                    ],
                )?;
            }
        }
        Ok(())
    }
}
