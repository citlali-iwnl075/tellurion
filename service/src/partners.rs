//! Custom OpenAI-compatible API partner registration (S4).
//!
//! Settings live beside the partner row (one-to-one) and never hold secrets.
//! Every successful write appends one `partnersChanged` event and stores an
//! idempotent receipt in the same transaction.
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
pub enum Edit {
    Create(CreatePartner),
    Patch(String, PatchPartner),
    Delete(String, DeletePartner),
}

pub enum Saved {
    Partner(Box<Partner>),
    Deleted(DeletedPartner),
}

struct Stored {
    name: String,
    brand: String,
    base_url: String,
    models: Vec<String>,
    efforts: Vec<String>,
    revision: i64,
    default_model: String,
    default_effort: Option<String>,
}

fn label(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 100 || name.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(trimmed.to_owned())
}

fn brand_name(brand: &ApiBrand) -> Result<String> {
    match serde_json::to_value(brand).map_err(|_| Error::Storage)? {
        serde_json::Value::String(s) => Ok(s),
        _ => Err(Error::Storage),
    }
}

fn brand_value(brand: &str) -> Result<ApiBrand> {
    serde_json::from_value(serde_json::Value::String(brand.to_owned())).map_err(|_| Error::Storage)
}

fn model_list(items: &[String]) -> Result<()> {
    if items.is_empty() || items.len() > 256 {
        return Err(Error::Invalid);
    }
    for (index, item) in items.iter().enumerate() {
        if item.is_empty()
            || item.len() > 256
            || item.trim() != item
            || item.chars().any(char::is_control)
            || items[..index].contains(item)
        {
            return Err(Error::Invalid);
        }
    }
    Ok(())
}

fn effort_list(items: &[String]) -> Result<()> {
    if items.len() > 32 {
        return Err(Error::Invalid);
    }
    for (index, item) in items.iter().enumerate() {
        if item.is_empty()
            || item.len() > 32
            || item.trim() != item
            || item.chars().any(char::is_control)
            || items[..index].contains(item)
        {
            return Err(Error::Invalid);
        }
    }
    Ok(())
}

fn settle_effort(
    efforts: &[String],
    requested: Option<String>,
    old: Option<String>,
) -> Result<Option<String>> {
    if efforts.is_empty() {
        return Ok(None);
    }
    let next = match requested {
        Some(effort) => {
            if !efforts.contains(&effort) {
                return Err(Error::Invalid);
            }
            effort
        }
        None => match old {
            Some(effort) if efforts.contains(&effort) => effort,
            _ => efforts[0].clone(),
        },
    };
    Ok(Some(next))
}

fn parse_port(port: &str) -> Result<u32> {
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Invalid);
    }
    let value: u32 = port.parse().map_err(|_| Error::Invalid)?;
    if value > 65535 {
        return Err(Error::Invalid);
    }
    Ok(value)
}

fn parse_authority(authority: &str) -> Result<(String, Option<u32>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']').ok_or(Error::Invalid)?;
        let inner = &rest[..end];
        if inner.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(Error::Invalid);
        }
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            None
        } else if let Some(raw) = after.strip_prefix(':') {
            Some(parse_port(raw)?)
        } else {
            return Err(Error::Invalid);
        };
        return Ok((format!("[{}]", inner.to_ascii_lowercase()), port));
    }
    if authority.contains(['[', ']']) || authority.matches(':').count() > 1 {
        return Err(Error::Invalid);
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, raw)) => (host, Some(parse_port(raw)?)),
        None => (authority, None),
    };
    if host.is_empty() || host.starts_with('.') || host.ends_with('.') {
        return Err(Error::Invalid);
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_') || b >= 0x80)
    {
        return Err(Error::Invalid);
    }
    Ok((host.to_owned(), port))
}

fn normalize_path(path: &str) -> Result<String> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if !trimmed.contains("/.") {
        return Ok(trimmed.to_owned());
    }
    let mut out: Vec<&str> = Vec::new();
    for segment in trimmed.split('/').skip(1) {
        match segment {
            "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    if out.is_empty() {
        Ok(String::new())
    } else {
        Ok(format!("/{}", out.join("/")))
    }
}

fn base_url(input: &str) -> Result<String> {
    if input.is_empty() || input.len() > 2048 {
        return Err(Error::Invalid);
    }
    if input.chars().any(|c| c.is_control() || c.is_whitespace())
        || input.contains(['\\', '?', '#'])
    {
        return Err(Error::Invalid);
    }
    let bytes = input.as_bytes();
    let (scheme, rest, default_port) =
        if bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://") {
            ("https", &input[8..], 443u32)
        } else if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://") {
            ("http", &input[7..], 80u32)
        } else {
            return Err(Error::Invalid);
        };
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains(['@', '%']) || authority.ends_with(':') {
        return Err(Error::Invalid);
    }
    let (host, port) = parse_authority(authority)?;
    let host = host.to_ascii_lowercase();
    let local = host == "localhost" || host == "127.0.0.1" || host == "[::1]";
    if scheme == "http" && !local {
        return Err(Error::Invalid);
    }
    let port_part = match port {
        Some(port) if port == default_port => String::new(),
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    let path = normalize_path(path)?;
    let out = format!("{scheme}://{host}{port_part}{path}");
    if out.len() > 2048 {
        return Err(Error::Invalid);
    }
    Ok(out)
}

fn parse_list(raw: &str) -> Result<Vec<String>> {
    serde_json::from_str(raw).map_err(|_| Error::Storage)
}

fn read(tx: &Connection, id: &str) -> Result<Option<Stored>> {
    let row = tx
        .query_row(
            "SELECT p.name,s.brand,s.base_url,s.models,s.efforts,s.revision,p.model,p.effort,s.deleted
             FROM partner p JOIN partner_setting s ON s.partner_id=p.id WHERE p.id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, i64>(8)?,
                ))
            },
        )
        .optional()?;
    let Some((
        name,
        brand,
        base_url,
        models,
        efforts,
        revision,
        default_model,
        default_effort,
        deleted,
    )) = row
    else {
        return Ok(None);
    };
    if deleted != 0 {
        return Ok(None);
    }
    Ok(Some(Stored {
        name,
        brand,
        base_url,
        models: parse_list(&models)?,
        efforts: parse_list(&efforts)?,
        revision,
        default_model: default_model.unwrap_or_default(),
        default_effort,
    }))
}

#[allow(clippy::too_many_arguments)]
fn render(
    id: &str,
    name: &str,
    brand: &str,
    base_url: &str,
    models: &[String],
    efforts: &[String],
    default_model: &str,
    default_effort: &Option<String>,
    revision: i64,
) -> Result<Partner> {
    Ok(Partner {
        id: id.to_owned(),
        name: name.to_owned(),
        provider: brand.to_owned(),
        avatar: brand.to_owned(),
        model: Some(default_model.to_owned()),
        effort: default_effort.clone(),
        kind: Some(PartnerKind::Api),
        brand: Some(brand_value(brand)?),
        base_url: Some(base_url.to_owned()),
        models: Some(models.to_vec()),
        efforts: Some(efforts.to_vec()),
        revision: Some(revision),
    })
}

fn busy(tx: &Connection, id: &str) -> Result<bool> {
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM run WHERE partner_id=? AND status IN ('queued','running')",
        [id],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

/// Only shipped adapters may create a new CLI identity. The desktop catalog
/// owns discovery and argv; the service never receives a program or path.
pub(crate) fn acp_name(id: &str) -> Option<&'static str> {
    match id {
        "qwen" => Some("Qwen Code"),
        "kimi" => Some("Kimi Code"),
        "copilot" => Some("GitHub Copilot CLI"),
        "cursor" => Some("Cursor CLI"),
        "opencode" => Some("OpenCode"),
        "gemini-cli" => Some("Gemini CLI"),
        "codebuddy" => Some("CodeBuddy"),
        "droid" => Some("Droid"),
        "goose" => Some("Goose"),
        "auggie" => Some("Auggie"),
        "qoder" => Some("Qoder"),
        "vibe" => Some("Mistral Vibe"),
        "kiro" => Some("Kiro"),
        "hermes" => Some("Hermes"),
        "snow" => Some("Snow CLI"),
        "openclaw" => Some("OpenClaw"),
        "pi" => Some("Pi"),
        "autohand" => Some("Autohand Code"),
        "deepagents" => Some("DeepAgents"),
        "dimcode" => Some("DimCode"),
        "dirac" => Some("Dirac"),
        "glm-agent" => Some("GLM Agent"),
        "grok-build" => Some("Grok Build"),
        "kilo" => Some("Kilo Code"),
        "nova" => Some("Nova"),
        "sigit" => Some("siGit Code"),
        "amp" => Some("Amp"),
        "cortex-code" => Some("Cortex Code"),
        "corust-agent" => Some("Corust Agent"),
        "devin" => Some("Devin"),
        "harn" => Some("Harn"),
        "junie" => Some("Junie"),
        "poolside" => Some("Poolside"),
        "stakpak" => Some("Stakpak"),
        "vtcode" => Some("VT Code"),
        "mimo-code" => Some("MiMo Code"),
        "omp" => Some("omp"),
        "cline" => Some("Cline"),
        "gitlab-duo" => Some("GitLab Duo"),
        "minimax-code" => Some("MiniMax Code"),
        "kimchi" => Some("Kimchi"),
        "crow-cli" => Some("Crow CLI"),
        "fast-agent" => Some("fast-agent"),
        "minion-code" => Some("Minion Code"),
        _ => None,
    }
}

/// Pause keeps membership. Removing leaves all teams without deleting history or credentials.
/// Only the dedicated custom-partner delete operation revokes a stored key.
pub fn set_access(db: &mut Connection, cmd: SetPartnerAccess) -> Result<PartnerAccessReceipt> {
    let key = &cmd.request_id;
    let id = &cmd.partner_id;
    let digest = fingerprint(key, &("partner-access", &cmd))?;
    let tx = db.transaction()?;
    if let Some(seq) = previous(&tx, key, &digest)? {
        return Ok(PartnerAccessReceipt { seq });
    }
    // S369: installing an executable alone never adds a partner. Only the
    // desktop access action can opt in. A failed revision check rolls this back.
    let agent = acp_name(id);
    if let (Some(name), PartnerAccess::Active) = (agent, &cmd.state) {
        tx.execute(
            "INSERT OR IGNORE INTO partner(id,device_id,provider,name,avatar)
             VALUES(?1,'desktop',?1,?2,?1)",
            params![id, name],
        )?;
    }
    // Imported historical identities are not configurable providers.
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM partner p LEFT JOIN partner_setting s ON s.partner_id=p.id
         WHERE p.id=? AND (p.id IN ('claude','codex','gemini','deepseek') OR (? AND p.provider=p.id) OR s.deleted=0))",
        params![id, agent.is_some()],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(Error::Missing);
    }
    let last: i64 = tx.query_row(
        "SELECT COALESCE(MAX(seq),0) FROM event WHERE partner_id=? AND kind='partnersChanged'",
        [id],
        |row| row.get(0),
    )?;
    if cmd.expected_seq < last || cmd.expected_seq > crate::db::seq(&tx)? {
        return Err(Error::Revision);
    }
    if !matches!(cmd.state, PartnerAccess::Active) && busy(&tx, id)? {
        return Err(Error::PartnerBusy);
    }
    let state = match cmd.state {
        PartnerAccess::Active => None,
        PartnerAccess::Paused => Some("paused"),
        PartnerAccess::Removed => Some("removed"),
    };
    // Imports can add historical memberships even while a partner is removed.
    // Re-adding the profile must not silently grant access to those teams.
    tx.execute(
        "INSERT OR IGNORE INTO hidden_member(team_id,partner_id)
         SELECT team_id,partner_id FROM membership WHERE partner_id=?1 AND
         (?2='removed' OR EXISTS(SELECT 1 FROM partner_access WHERE partner_id=?1 AND state='removed'))",
        params![id, state],
    )?;
    if let Some(state) = state {
        tx.execute(
            "INSERT INTO partner_access(partner_id,state) VALUES(?,?)
             ON CONFLICT(partner_id) DO UPDATE SET state=excluded.state",
            params![id, state],
        )?;
    } else {
        tx.execute("DELETE FROM partner_access WHERE partner_id=?", [id])?;
    }
    let seq = Change::Partners(id, last + 1).append(&tx, now(&tx)?, Some((key, &digest)))?;
    tx.commit()?;
    Ok(PartnerAccessReceipt { seq })
}

pub fn edit(db: &mut Connection, cmd: Edit) -> Result<Saved> {
    let key = match &cmd {
        Edit::Create(v) => v.request_id.clone(),
        Edit::Patch(_, v) => v.request_id.clone(),
        Edit::Delete(_, v) => v.request_id.clone(),
    };
    let digest = fingerprint(&key, &cmd)?;
    let tx = db.transaction()?;
    if previous(&tx, &key, &digest)?.is_some() {
        let body: String = tx.query_row(
            "SELECT body FROM partner_receipt WHERE request_id=?",
            [&key],
            |r| r.get(0),
        )?;
        let saved = match &cmd {
            Edit::Delete(..) => {
                Saved::Deleted(serde_json::from_str(&body).map_err(|_| Error::Storage)?)
            }
            _ => Saved::Partner(serde_json::from_str(&body).map_err(|_| Error::Storage)?),
        };
        return Ok(saved);
    }
    match cmd {
        Edit::Create(v) => {
            let name = label(&v.name)?;
            let brand = brand_name(&v.brand)?;
            let base_url = base_url(&v.base_url)?;
            model_list(&v.models)?;
            effort_list(&v.efforts)?;
            if !v.models.contains(&v.default_model) {
                return Err(Error::Invalid);
            }
            let default_effort = settle_effort(&v.efforts, v.default_effort.clone(), None)?;
            let id = format!("custom-{}", Uuid::new_v4());
            tx.execute(
                "INSERT INTO partner(id,device_id,provider,name,avatar,model,effort)
                 VALUES(?,'desktop',?,?,?,?,?)",
                params![id, brand, name, brand, v.default_model, default_effort],
            )?;
            let models = serde_json::to_string(&v.models).map_err(|_| Error::Storage)?;
            let efforts = serde_json::to_string(&v.efforts).map_err(|_| Error::Storage)?;
            tx.execute(
                "INSERT INTO partner_setting(partner_id,brand,base_url,models,efforts,revision,deleted)
                 VALUES(?,?,?,?,?,1,0)",
                params![id, brand, base_url, models, efforts],
            )?;
            let partner = render(
                &id,
                &name,
                &brand,
                &base_url,
                &v.models,
                &v.efforts,
                &v.default_model,
                &default_effort,
                1,
            )?;
            let body = serde_json::to_string(&partner).map_err(|_| Error::Storage)?;
            Change::Partners(&id, 1).append(&tx, now(&tx)?, Some((&key, &digest[..])))?;
            tx.execute(
                "INSERT INTO partner_receipt(request_id,body) VALUES(?,?)",
                params![key, body],
            )?;
            tx.commit()?;
            Ok(Saved::Partner(Box::new(partner)))
        }
        Edit::Patch(id, v) => {
            let stored = read(&tx, &id)?.ok_or(Error::Missing)?;
            if v.expected_revision != stored.revision {
                return Err(Error::Revision);
            }
            let name = match &v.name {
                Some(name) => label(name)?,
                None => stored.name.clone(),
            };
            let brand = match &v.brand {
                Some(brand) => brand_name(brand)?,
                None => stored.brand.clone(),
            };
            let base_url = match &v.base_url {
                Some(url) => base_url(url)?,
                None => stored.base_url.clone(),
            };
            let models = match &v.models {
                Some(items) => {
                    model_list(items)?;
                    items.clone()
                }
                None => stored.models.clone(),
            };
            let efforts = match &v.efforts {
                Some(items) => {
                    effort_list(items)?;
                    items.clone()
                }
                None => stored.efforts.clone(),
            };
            let default_model = v
                .default_model
                .clone()
                .unwrap_or_else(|| stored.default_model.clone());
            if !models.contains(&default_model) {
                return Err(Error::Invalid);
            }
            let default_effort = settle_effort(
                &efforts,
                v.default_effort.clone(),
                stored.default_effort.clone(),
            )?;
            let dispatch_changed = v.brand.is_some()
                || v.base_url.is_some()
                || v.models.is_some()
                || v.default_model.is_some()
                || v.efforts.is_some()
                || v.default_effort.is_some();
            if !dispatch_changed && v.name.is_none() {
                return Err(Error::Invalid);
            }
            let changed_target = base_url != stored.base_url || brand != stored.brand;
            if dispatch_changed && busy(&tx, &id)? {
                return Err(Error::Revision);
            }
            let revision = stored.revision + 1;
            tx.execute(
                "UPDATE partner SET name=?,provider=?,avatar=?,model=?,effort=? WHERE id=?",
                params![name, brand, brand, default_model, default_effort, id],
            )?;
            let models_json = serde_json::to_string(&models).map_err(|_| Error::Storage)?;
            let efforts_json = serde_json::to_string(&efforts).map_err(|_| Error::Storage)?;
            tx.execute(
                "UPDATE partner_setting
                 SET brand=?,base_url=?,models=?,efforts=?,revision=?,endpoint_version=endpoint_version+?
                 WHERE partner_id=?",
                params![brand, base_url, models_json, efforts_json, revision, changed_target, id],
            )?;
            let partner = render(
                &id,
                &name,
                &brand,
                &base_url,
                &models,
                &efforts,
                &default_model,
                &default_effort,
                revision,
            )?;
            let body = serde_json::to_string(&partner).map_err(|_| Error::Storage)?;
            Change::Partners(&id, revision).append(&tx, now(&tx)?, Some((&key, &digest[..])))?;
            tx.execute(
                "INSERT INTO partner_receipt(request_id,body) VALUES(?,?)",
                params![key, body],
            )?;
            tx.commit()?;
            Ok(Saved::Partner(Box::new(partner)))
        }
        Edit::Delete(id, v) => {
            let stored = read(&tx, &id)?.ok_or(Error::Missing)?;
            if v.expected_revision != stored.revision {
                return Err(Error::Revision);
            }
            if busy(&tx, &id)? {
                return Err(Error::Revision);
            }
            let revision = stored.revision + 1;
            tx.execute(
                "UPDATE partner_setting SET deleted=1,revision=? WHERE partner_id=?",
                params![revision, id],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO hidden_member(team_id,partner_id)
                 SELECT team_id,partner_id FROM membership WHERE partner_id=?",
                [&id],
            )?;
            Change::Partners(&id, revision).append(&tx, now(&tx)?, Some((&key, &digest[..])))?;
            let deleted = DeletedPartner {
                id: id.clone(),
                revision,
            };
            let body = serde_json::to_string(&deleted).map_err(|_| Error::Storage)?;
            tx.execute(
                "INSERT INTO partner_receipt(request_id,body) VALUES(?,?)",
                params![key, body],
            )?;
            tx.commit()?;
            Ok(Saved::Deleted(deleted))
        }
    }
}

/// Reject a dispatch whose team override no longer matches the custom
/// partner's offered model/effort lists. Never falls back to another partner.
pub fn check_dispatch(tx: &Connection, channel: &str, ids: Option<&[String]>) -> Result<()> {
    if ids.is_some_and(|targets| targets.len() > 64) {
        return Err(Error::Invalid);
    }
    let row = tx
        .query_row(
            "SELECT team_id,partner_id FROM channel WHERE id=?",
            [channel],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((team, direct)) = row else {
        return Ok(());
    };
    let targets: Vec<String> = match (direct, ids) {
        (Some(partner), _) => {
            if !crate::collaboration::owner_allowed(tx, channel, &partner)? {
                return Err(Error::Missing);
            }
            vec![partner]
        }
        (None, Some(list)) => list.to_vec(),
        (None, None) => {
            // Legacy history-only sends remain valid for a pristine workspace,
            // but an emptied team must wait until it has a recipient again.
            let emptied: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM membership WHERE team_id=?1)
                 AND NOT EXISTS(SELECT 1 FROM active_member WHERE team_id=?1)",
                [&team],
                |row| row.get(0),
            )?;
            return if emptied { Err(Error::Missing) } else { Ok(()) };
        }
    };
    for partner in targets {
        let setting = tx
            .query_row(
                "SELECT models,efforts FROM partner_setting WHERE partner_id=? AND deleted=0",
                [&partner],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((models_raw, efforts_raw)) = setting else {
            continue;
        };
        let override_row = tx
            .query_row(
                "SELECT model,effort FROM team_override WHERE team_id=? AND partner_id=?",
                params![team, partner],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                    ))
                },
            )
            .optional()?;
        let Some((model, effort)) = override_row else {
            continue;
        };
        let models = parse_list(&models_raw)?;
        let efforts = parse_list(&efforts_raw)?;
        if model.as_ref().is_some_and(|m| !models.contains(m))
            || effort.as_ref().is_some_and(|e| !efforts.contains(e))
        {
            return Err(Error::Revision);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{ApiBrand, CreatePartner, DeletePartner, PatchPartner};
    use rusqlite::Connection;

    fn memory() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        db
    }

    fn create(request: &str, url: &str) -> CreatePartner {
        CreatePartner {
            request_id: request.to_owned(),
            name: "  My API  ".to_owned(),
            brand: ApiBrand::Custom,
            base_url: url.to_owned(),
            models: vec!["model-a".to_owned(), "model-b".to_owned()],
            default_model: "model-a".to_owned(),
            efforts: vec!["low".to_owned(), "high".to_owned()],
            default_effort: Some("high".to_owned()),
        }
    }

    #[test]
    fn normalizes_base_url() {
        assert_eq!(
            base_url("HTTPS://Example.COM:443/v1/").unwrap(),
            "https://example.com/v1"
        );
        assert_eq!(
            base_url("http://127.0.0.1:8080/v1//").unwrap(),
            "http://127.0.0.1:8080/v1"
        );
        assert_eq!(base_url("http://localhost:80").unwrap(), "http://localhost");
        assert!(base_url("http://example.com/v1").is_err());
        assert!(base_url("https://user:pass@example.com/v1").is_err());
        assert!(base_url("https://example.com/v1?x=1").is_err());
        assert!(base_url("https://example.com/v1#x").is_err());
        assert!(base_url("https://example.com\\v1").is_err());
        assert!(base_url("ftp://example.com").is_err());
        assert!(base_url("http://[::1]:3000/v1/").is_ok());
        assert!(base_url("http://[::2]:3000/v1/").is_err());
    }

    #[test]
    fn create_patch_delete_roundtrip_and_idempotency() {
        let mut db = memory();
        let cmd = create("r1", "https://example.com/v1/");
        let Saved::Partner(first) = edit(&mut db, Edit::Create(cmd)).ok().unwrap() else {
            panic!("create");
        };
        assert!(first.id.starts_with("custom-"));
        assert_eq!(first.base_url.as_deref(), Some("https://example.com/v1"));
        assert_eq!(first.avatar, "custom");
        assert_eq!(first.provider, "custom");
        assert_eq!(first.model.as_deref(), Some("model-a"));
        assert_eq!(first.effort.as_deref(), Some("high"));
        assert_eq!(first.revision, Some(1));
        // Same request + body replays without a second event.
        let Saved::Partner(replay) = edit(
            &mut db,
            Edit::Create(create("r1", "https://example.com/v1/")),
        )
        .ok()
        .unwrap() else {
            panic!("replay");
        };
        assert_eq!(replay.id, first.id);
        let events: i64 = db
            .query_row(
                "SELECT count(*) FROM event WHERE kind='partnersChanged'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(events, 1);
        // Event has no settings content: only ids/version.
        let (entity, version): (String, i64) = db
            .query_row(
                "SELECT entity_id,version FROM event WHERE kind='partnersChanged'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(entity, first.id);
        assert_eq!(version, 1);
        // Same request id with another body or target is rejected.
        assert!(matches!(
            edit(
                &mut db,
                Edit::Create(create("r1", "https://other.example/v1"))
            ),
            Err(Error::KeyReuse)
        ));
        let patch = PatchPartner {
            request_id: "r2".to_owned(),
            expected_revision: 2,
            name: None,
            brand: None,
            base_url: None,
            models: None,
            default_model: None,
            efforts: None,
            default_effort: None,
        };
        assert!(matches!(
            edit(&mut db, Edit::Patch(first.id.clone(), patch)),
            Err(Error::Revision)
        ));
        let patch = PatchPartner {
            request_id: "r3".to_owned(),
            expected_revision: 1,
            name: Some("Renamed".to_owned()),
            brand: Some(ApiBrand::Moonshot),
            base_url: Some("http://localhost:11434/v1/".to_owned()),
            models: Some(vec!["only".to_owned()]),
            default_model: Some("only".to_owned()),
            efforts: Some(vec![]),
            default_effort: Some("high".to_owned()),
        };
        let Saved::Partner(patched) = edit(&mut db, Edit::Patch(first.id.clone(), patch))
            .ok()
            .unwrap()
        else {
            panic!("patch");
        };
        assert_eq!(patched.name, "Renamed");
        assert_eq!(patched.provider, "moonshot");
        assert_eq!(patched.avatar, "moonshot");
        assert_eq!(
            patched.base_url.as_deref(),
            Some("http://localhost:11434/v1")
        );
        assert_eq!(patched.effort, None);
        assert_eq!(patched.revision, Some(2));
        // Deleting hides the partner from listings and team membership.
        let del = DeletePartner {
            request_id: "r4".to_owned(),
            expected_revision: 2,
        };
        let Saved::Deleted(deleted) = edit(&mut db, Edit::Delete(first.id.clone(), del))
            .ok()
            .unwrap()
        else {
            panic!("delete");
        };
        assert_eq!(deleted.revision, 3);
        let list = crate::db::partners(&mut db).unwrap();
        assert!(list.items.iter().all(|p| p.id != first.id));
        // Old revision delete fails, replayed delete succeeds.
        assert!(matches!(
            edit(
                &mut db,
                Edit::Delete(
                    first.id.clone(),
                    DeletePartner {
                        request_id: "r5".to_owned(),
                        expected_revision: 2
                    }
                )
            ),
            Err(Error::Missing)
        ));
        assert!(matches!(
            edit(
                &mut db,
                Edit::Patch(
                    first.id.clone(),
                    PatchPartner {
                        request_id: "r6".to_owned(),
                        expected_revision: 3,
                        name: None,
                        brand: None,
                        base_url: None,
                        models: None,
                        default_model: None,
                        efforts: None,
                        default_effort: None,
                    }
                )
            ),
            Err(Error::Missing)
        ));
    }

    #[test]
    fn inactive_partner_cannot_be_woken_by_direct_or_team_and_remove_survives_import() {
        let mut db = memory();
        db.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        let change = |state, request: &str, expected_seq| SetPartnerAccess {
            request_id: request.into(),
            partner_id: "codex".into(),
            state,
            expected_seq,
        };
        let removed = set_access(&mut db, change(PartnerAccess::Removed, "off", 0)).unwrap();
        assert!(!crate::collaboration::owner_allowed(&db, "direct", "codex").unwrap());
        assert!(!crate::collaboration::owner_allowed(&db, "general", "codex").unwrap());
        assert!(matches!(
            check_dispatch(&db, "direct", None),
            Err(Error::Missing)
        ));
        db.execute_batch(
            "INSERT INTO team(id,device_id,name) VALUES('old','desktop','Imported');
           INSERT INTO membership(team_id,partner_id) VALUES('old','codex');",
        )
        .unwrap();
        set_access(&mut db, change(PartnerAccess::Active, "on", removed.seq)).unwrap();
        let n: i64 = db
            .query_row(
                "SELECT count(*) FROM active_member WHERE partner_id='codex'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn access_rolls_back_if_its_event_cannot_be_saved() {
        let mut db = memory();
        db.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_change BEFORE INSERT ON event
            BEGIN SELECT RAISE(ABORT,'simulate write failure'); END;",
        )
        .unwrap();
        let result = set_access(
            &mut db,
            SetPartnerAccess {
                request_id: "fail".into(),
                partner_id: "codex".into(),
                state: PartnerAccess::Removed,
                expected_seq: 0,
            },
        );
        assert!(matches!(result, Err(Error::Storage)));
        let counts: (i64, i64) = db.query_row(
            "SELECT (SELECT count(*) FROM partner_access), (SELECT count(*) FROM hidden_member)",
            [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(counts, (0, 0));
        assert!(crate::collaboration::owner_allowed(&db, "direct", "codex").unwrap());
    }

    #[test]
    fn stale_override_blocks_dispatch() {
        let mut db = memory();
        let Saved::Partner(partner) = edit(
            &mut db,
            Edit::Create(create("c1", "https://example.com/v1")),
        )
        .ok()
        .unwrap() else {
            panic!("create");
        };
        db.execute_batch(&format!(
            "INSERT INTO team(id,device_id,name) VALUES('t1','desktop','T');
             INSERT INTO membership(team_id,partner_id) VALUES('t1','{}');
             INSERT INTO channel(id,team_id,name,kind) VALUES('g1','t1','General','team');
             INSERT INTO team_override(team_id,partner_id,model,effort,revision,device_id)
             VALUES('t1','{}','model-a','low',1,'desktop');",
            partner.id, partner.id
        ))
        .unwrap();
        assert!(check_dispatch(&db, "g1", Some(std::slice::from_ref(&partner.id))).is_ok());
        db.execute(
            "UPDATE team_override SET model='gone' WHERE team_id='t1' AND partner_id=?",
            [&partner.id],
        )
        .unwrap();
        assert!(matches!(
            check_dispatch(&db, "g1", Some(std::slice::from_ref(&partner.id))),
            Err(Error::Revision)
        ));
        // Deleting while a run is queued is refused.
        db.execute_batch("INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m1','g1',1,'msg1','owner','You','owner','desktop','test',1)").unwrap();
        db.execute("INSERT INTO recipient VALUES('m1',?)", [&partner.id])
            .unwrap();
        db.execute(
            "INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('run1','m1',?,'desktop','queued')",
            [&partner.id],
        )
        .unwrap();
        assert!(matches!(
            edit(
                &mut db,
                Edit::Delete(
                    partner.id.clone(),
                    DeletePartner {
                        request_id: "d1".to_owned(),
                        expected_revision: 1
                    }
                )
            ),
            Err(Error::Revision)
        ));
    }
}
