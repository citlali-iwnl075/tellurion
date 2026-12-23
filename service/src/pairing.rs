//! S14 device pairing (loopback simulation), public-key challenges and per-device revocation.
//!
//! Only the eight pairing endpoints are exposed; callers must still
//! pass the existing local Host/Origin/Bearer middleware in http.rs. All plaintext codes, salts,
//! candidates and challenges live in memory and are dropped on restart; bindings live in SQLite.
use axum::Json;
use axum::extract::{Path, State};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::http::{App, Body, parse};
use crate::{Error, Result};

pub(crate) mod phone;
pub(crate) mod sections;

pub const INVITE_TTL_MS: i64 = 120_000;
pub const CHALLENGE_TTL_MS: i64 = 30_000;
pub const MAX_CODE_FAILURES: u32 = 5;
pub const NAME_MAX_BYTES: usize = 96;
pub const PAIR_PREFIX: &str = "Tellurion/pair/v1";
pub const PROVE_PREFIX: &str = "Tellurion/prove/v1";

// Grants are audit history. A new process owns no sessions from the previous process.
pub(crate) fn recover(conn: &mut Connection) -> Result<()> {
    let at = now_ms();
    let tx = conn.transaction()?;
    tx.execute(
        r#"UPDATE "grant" SET ended_at=? WHERE ended_at IS NULL"#,
        [at],
    )?;
    tx.execute(
        "UPDATE remote_session SET ended_at=? WHERE ended_at IS NULL",
        [at],
    )?;
    tx.commit()?;
    Ok(())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

#[derive(Default)]
struct Memory {
    invitation: Option<InviteState>,
    candidate: Option<Candidate>,
    challenges: HashMap<String, Challenge>,
}

impl Memory {
    fn sweep(&mut self, mono: Instant) {
        if self.invitation.as_ref().is_some_and(|i| i.expired(mono)) {
            self.invitation = None;
        }
        if self.candidate.as_ref().is_some_and(|c| c.expired(mono)) {
            self.candidate = None;
        }
        self.challenges.retain(|_, c| !c.expired(mono));
    }
}

/// Handle to the pairing memory. Cloned into App and shared between handlers.
#[derive(Clone)]
pub struct Pairing {
    memory: Arc<Mutex<Memory>>,
}

impl Pairing {
    pub fn new() -> Self {
        Self {
            memory: Arc::new(Mutex::new(Memory::default())),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Memory> {
        self.memory
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

struct InviteState {
    invite_id: String,
    salt: [u8; 16],
    digest: [u8; 32],
    failures: u32,
    expires_at: i64,
    deadline: Instant,
}

impl InviteState {
    fn expired(&self, mono: Instant) -> bool {
        mono >= self.deadline
    }

    /// Constant-time comparison of SHA-256(salt || code) against the stored digest.
    fn matches_code(&self, code: &str) -> bool {
        let mut hash = Sha256::new();
        hash.update(self.salt);
        hash.update(code.as_bytes());
        let computed = hash.finalize();
        bool::from(computed.as_slice().ct_eq(&self.digest))
    }
}

struct Candidate {
    invite_id: String,
    name: String,
    platform: String,
    public_key: Vec<u8>,
    fingerprint: String,
    expires_at: i64,
    deadline: Instant,
}

impl Candidate {
    fn expired(&self, mono: Instant) -> bool {
        mono >= self.deadline
    }
}

struct Challenge {
    nonce: String,
    generation: u64,
    deadline: Instant,
}

impl Challenge {
    fn expired(&self, mono: Instant) -> bool {
        mono >= self.deadline
    }
}

// ---------------------------------------------------------------------------
// DTOs (strict, camelCase, deny unknown fields)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationView {
    invite_id: String,
    expires_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    invite_id: String,
    code: String,
    expires_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    name: String,
    platform: String,
    fingerprint: String,
    invite_id: String,
    expires_at: i64,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    id: String,
    name: String,
    platform: String,
    fingerprint: String,
    generation: u64,
    paired_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePage {
    now: i64,
    items: Vec<Device>,
    pending: Option<Pending>,
    invitation: Option<InvitationView>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairBody {
    invite_id: String,
    code: String,
    name: String,
    platform: String,
    public_key: String,
    signature: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairAccepted {
    status: &'static str,
    fingerprint: String,
    expires_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionBody {
    allow: bool,
    #[serde(default)]
    fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionResult {
    device: Option<Device>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeBody {
    expected_generation: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revoked {
    id: String,
    generation: u64,
    revoked_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChallengeBody {
    fingerprint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChallengeIssued {
    device_id: String,
    generation: u64,
    nonce: String,
    expires_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProveBody {
    device_id: String,
    generation: u64,
    nonce: String,
    signature: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proved {
    device_id: String,
    generation: u64,
}

// ---------------------------------------------------------------------------
// Validation and encoding helpers
// ---------------------------------------------------------------------------

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn is_lower_hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes * 2
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_code(code: &str) -> bool {
    code.len() == 8 && code.bytes().all(|b| b.is_ascii_digit())
}

fn valid_platform(platform: &str) -> bool {
    matches!(platform, "android" | "ios" | "ipados")
}

fn valid_name(name: &str) -> bool {
    if name.is_empty() || name.len() > NAME_MAX_BYTES {
        return false;
    }
    if name.trim() != name {
        return false;
    }
    name.chars().all(|c| {
        !c.is_control()
            && !matches!(
                c as u32,
                0x061C | 0x200E | 0x200F | 0x202A..=0x202E | 0x2066..=0x2069
            )
    })
}

fn valid_fingerprint(value: &str) -> bool {
    is_lower_hex(value, 32)
}

fn valid_device_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn fingerprint_of(public_key: &[u8]) -> String {
    hex_encode(&Sha256::digest(public_key))
}

fn pair_message(invite_id: &str, public_key: &str, platform: &str, name: &str) -> String {
    format!("{PAIR_PREFIX}\n{invite_id}\n{public_key}\n{platform}\n{name}")
}

fn prove_message(device_id: &str, generation: u64, nonce: &str) -> String {
    format!("{PROVE_PREFIX}\n{device_id}\n{generation}\n{nonce}")
}

fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let rng = SystemRandom::new();
    let mut out = [0u8; N];
    rng.fill(&mut out).map_err(|_| Error::Storage)?;
    Ok(out)
}

/// Eight decimal digits (leading zeros kept), uniformly sampled with rejection sampling.
fn random_code() -> Result<String> {
    let rng = SystemRandom::new();
    let mut code = String::with_capacity(8);
    let mut buf = [0u8; 32];
    while code.len() < 8 {
        rng.fill(&mut buf).map_err(|_| Error::Storage)?;
        for byte in buf {
            if code.len() == 8 {
                break;
            }
            if byte < 250 {
                code.push(char::from(b'0' + byte % 10));
            }
        }
    }
    Ok(code)
}

fn code_digest(salt: &[u8; 16], code: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(salt);
    hash.update(code.as_bytes());
    hash.finalize().into()
}

fn fail_invitation(mem: &mut Memory) {
    let locked = match mem.invitation.as_mut() {
        Some(invitation) => {
            invitation.failures = invitation.failures.saturating_add(1);
            invitation.failures >= MAX_CODE_FAILURES
        }
        None => false,
    };
    if locked {
        mem.invitation = None;
    }
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

fn map_db_err(err: rusqlite::Error) -> Error {
    match &err {
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::ConstraintViolation
                && (code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                    || code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY) =>
        {
            Error::Revision
        }
        _ => Error::Storage,
    }
}

/// Confirm a pending candidate: first binding gets generation 1; rebinding a revoked key reuses
/// the device id and bumps the generation again. An active key can never be bound twice.
fn confirm_device(conn: &mut Connection, candidate: &Candidate, now: i64) -> Result<Device> {
    let tx = conn.transaction().map_err(map_db_err)?;
    let device = confirm_in_tx(&tx, candidate, now)?;
    tx.commit().map_err(map_db_err)?;
    Ok(device)
}

fn confirm_in_tx(tx: &Transaction<'_>, candidate: &Candidate, now: i64) -> Result<Device> {
    let existing: Option<(String, i64, Option<i64>)> = tx
        .query_row(
            "SELECT device_id, generation, revoked_at FROM pairing
             WHERE fingerprint = ?1 OR public_key = ?2 LIMIT 1",
            params![
                candidate.fingerprint.as_str(),
                candidate.public_key.as_slice()
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(map_db_err)?;
    let (id, generation) = match existing {
        Some((_, _, None)) => return Err(Error::Revision),
        Some((id, generation, Some(_))) => {
            let next = generation
                .checked_add(1)
                .filter(|next| *next > 0 && *next <= crate::db::MAX_SAFE)
                .ok_or(Error::Storage)?;
            tx.execute(
                "UPDATE device SET name = ?1, platform = ?2 WHERE id = ?3",
                params![
                    candidate.name.as_str(),
                    candidate.platform.as_str(),
                    id.as_str()
                ],
            )
            .map_err(map_db_err)?;
            tx.execute(
                "UPDATE pairing SET public_key = ?1, fingerprint = ?2, generation = ?3,
                    revoked_at = NULL, paired_at = ?4 WHERE device_id = ?5",
                params![
                    candidate.public_key.as_slice(),
                    candidate.fingerprint.as_str(),
                    next,
                    now,
                    id.as_str()
                ],
            )
            .map_err(map_db_err)?;
            (id, next)
        }
        None => {
            let id = format!("device-{}", Uuid::new_v4());
            tx.execute(
                "INSERT INTO device(id, name, platform) VALUES (?1, ?2, ?3)",
                params![
                    id.as_str(),
                    candidate.name.as_str(),
                    candidate.platform.as_str()
                ],
            )
            .map_err(map_db_err)?;
            tx.execute(
                "INSERT INTO pairing(device_id, public_key, generation, revoked_at, paired_at, fingerprint)
                 VALUES (?1, ?2, 1, NULL, ?3, ?4)",
                params![
                    id.as_str(),
                    candidate.public_key.as_slice(),
                    now,
                    candidate.fingerprint.as_str()
                ],
            )
            .map_err(map_db_err)?;
            (id, 1)
        }
    };
    tx.execute(
        "INSERT INTO audit(device_id, action, outcome, created_at) VALUES (?1, 'pair', 'ok', ?2)",
        params![id.as_str(), now],
    )
    .map_err(map_db_err)?;
    Ok(Device {
        id,
        name: candidate.name.clone(),
        platform: candidate.platform.clone(),
        fingerprint: candidate.fingerprint.clone(),
        generation: generation as u64,
        paired_at: now,
    })
}

/// Revoke one binding in a single transaction: bump generation, mark revoked_at, end every open
/// remote_session of that device and revoke its grants. Never touches other devices.
fn revoke_device(
    conn: &mut Connection,
    id: &str,
    expected_generation: u64,
    now: i64,
) -> Result<(Revoked, Option<String>)> {
    let tx = conn.transaction().map_err(map_db_err)?;
    let row: Option<(i64, Option<i64>, Option<String>)> = tx
        .query_row(
            "SELECT generation, revoked_at, fingerprint FROM pairing WHERE device_id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(map_db_err)?;
    let Some((generation, revoked_at, fingerprint)) = row else {
        return Err(Error::Missing);
    };
    if revoked_at.is_some()
        || expected_generation > crate::db::MAX_SAFE as u64
        || generation != expected_generation as i64
    {
        return Err(Error::Revision);
    }
    let next = generation
        .checked_add(1)
        .filter(|n| *n <= crate::db::MAX_SAFE)
        .ok_or(Error::Storage)?;
    let changed = tx
        .execute(
            "UPDATE pairing SET generation = ?1, revoked_at = ?2
             WHERE device_id = ?3 AND generation = ?4 AND revoked_at IS NULL",
            params![next, now, id, generation],
        )
        .map_err(map_db_err)?;
    if changed != 1 {
        return Err(Error::Revision);
    }
    tx.execute(
        "UPDATE remote_session SET ended_at = ?1 WHERE device_id = ?2 AND ended_at IS NULL",
        params![now, id],
    )
    .map_err(map_db_err)?;
    tx.execute(
        "UPDATE \"grant\" SET ended_at = ?1 WHERE ended_at IS NULL
         AND session_id IN (SELECT id FROM remote_session WHERE device_id = ?2)",
        params![now, id],
    )
    .map_err(map_db_err)?;
    tx.execute(
        "INSERT INTO audit(device_id, action, outcome, created_at) VALUES (?1, 'revoke', 'ok', ?2)",
        params![id, now],
    )
    .map_err(map_db_err)?;
    tx.commit().map_err(map_db_err)?;
    Ok((
        Revoked {
            id: id.to_string(),
            generation: next as u64,
            revoked_at: now,
        },
        fingerprint,
    ))
}

fn list_active(conn: &Connection) -> Result<Vec<Device>> {
    let mut stmt = conn.prepare(
            "SELECT d.id, d.name, d.platform, p.fingerprint, p.generation, p.paired_at
             FROM pairing p JOIN device d ON d.id = p.device_id
             WHERE p.revoked_at IS NULL AND p.paired_at IS NOT NULL AND p.fingerprint IS NOT NULL AND p.generation>0
             ORDER BY p.paired_at DESC, d.id",
        )?;
    let rows = stmt.query_map([], |row| {
        Ok(Device {
            id: row.get(0)?,
            name: row.get(1)?,
            platform: row.get(2)?,
            fingerprint: row.get(3)?,
            generation: row.get::<_, i64>(4)?.max(0) as u64,
            paired_at: row.get(5)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn lookup_active_by_fingerprint(
    conn: &Connection,
    fingerprint: &str,
) -> Result<Option<(String, u64)>> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT device_id, generation FROM pairing
                 WHERE fingerprint = ?1 AND revoked_at IS NULL",
            params![fingerprint],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(id, generation)| (generation > 0).then_some((id, generation as u64))))
}

/// S407: run `open` with the registered name while exactly this binding is active. The pairing
/// lock is held throughout, so a revocation cannot slip in (lock order: pairing -> remote).
pub(crate) fn with_active_device<T>(
    pairing: &Pairing,
    conn: &Connection,
    device_id: &str,
    generation: u64,
    open: impl FnOnce(&str) -> Result<T>,
) -> Result<T> {
    let _guard = pairing.lock();
    if !valid_device_id(device_id) || generation == 0 || generation > crate::db::MAX_SAFE as u64 {
        return Err(Error::Invalid);
    }
    let name: String = conn
        .query_row(
            "SELECT d.name FROM pairing p JOIN device d ON d.id = p.device_id
             WHERE p.device_id = ?1 AND p.generation = ?2 AND p.revoked_at IS NULL",
            params![device_id, generation as i64],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    open(&name)
}

fn lookup_active_by_device(conn: &Connection, device_id: &str) -> Result<Option<(Vec<u8>, u64)>> {
    let row: Option<(Vec<u8>, i64)> = conn
        .query_row(
            "SELECT public_key, generation FROM pairing
                 WHERE device_id = ?1 AND revoked_at IS NULL",
            params![device_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(key, generation)| (generation > 0).then_some((key, generation as u64))))
}

// ---------------------------------------------------------------------------
// Computer-side endpoints
// ---------------------------------------------------------------------------

pub async fn device_page(State(app): State<App>) -> Result<Json<DevicePage>> {
    let pairing = app.pairing;
    app.db
        .call(move |conn| {
            let now = now_ms();
            let items = list_active(conn)?;
            let mono = Instant::now();
            let mut mem = pairing.lock();
            mem.sweep(mono);
            let pending = mem.candidate.as_ref().map(|c| Pending {
                name: c.name.clone(),
                platform: c.platform.clone(),
                fingerprint: c.fingerprint.clone(),
                invite_id: c.invite_id.clone(),
                expires_at: c.expires_at,
            });
            let invitation = mem.invitation.as_ref().map(|i| InvitationView {
                invite_id: i.invite_id.clone(),
                expires_at: i.expires_at,
            });
            Ok(Json(DevicePage {
                now,
                items,
                pending,
                invitation,
            }))
        })
        .await
}

pub async fn create_pairing(
    State(app): State<App>,
    body: Body<serde_json::Value>,
) -> Result<Json<Invitation>> {
    // The request body must be exactly an empty JSON object: no fields, no extra data.
    let value = parse(body)?;
    let empty = value.as_object().is_some_and(|object| object.is_empty());
    if !empty {
        return Err(Error::Invalid);
    }
    let code = random_code()?;
    let invite_id = Uuid::new_v4().to_string();
    let salt: [u8; 16] = random_bytes()?;
    let digest = code_digest(&salt, &code);
    let now = now_ms();
    let expires_at = now.saturating_add(INVITE_TTL_MS);
    let deadline = Instant::now() + Duration::from_millis(INVITE_TTL_MS as u64);
    let mut mem = app.pairing.lock();
    mem.sweep(Instant::now());
    // A new invitation atomically replaces the previous code and any pending candidate.
    mem.invitation = Some(InviteState {
        invite_id: invite_id.clone(),
        salt,
        digest,
        failures: 0,
        expires_at,
        deadline,
    });
    mem.candidate = None;
    Ok(Json(Invitation {
        invite_id,
        code,
        expires_at,
    }))
}

pub async fn pairing_decision(
    State(app): State<App>,
    Path(invite_id): Path<String>,
    body: Body<DecisionBody>,
) -> Result<Json<DecisionResult>> {
    let req = parse(body)?;
    if invite_id.is_empty() || invite_id.len() > 64 {
        return Err(Error::Invalid);
    }
    let fingerprint = if req.allow {
        let fp = req.fingerprint.ok_or(Error::Invalid)?;
        if !valid_fingerprint(&fp) {
            return Err(Error::Invalid);
        }
        Some(fp)
    } else {
        if req.fingerprint.is_some() {
            return Err(Error::Invalid);
        }
        None
    };
    let pairing = app.pairing;
    app.db
        .call(move |conn| {
            let mut mem = pairing.lock();
            mem.sweep(Instant::now());
            if let Some(fp) = fingerprint {
                let candidate = mem
                    .candidate
                    .as_ref()
                    .filter(|c| c.invite_id == invite_id && c.fingerprint == fp)
                    .ok_or(Error::Revision)?;
                let device = app.remote.update_binding(|| {
                    let device = confirm_device(conn, candidate, now_ms())?;
                    let change = crate::remote_http::BindingChange::Paired(
                        device.id.clone(),
                        device.generation,
                    );
                    Ok((device, change))
                })?;
                mem.candidate = None;
                return Ok(Json(DecisionResult {
                    device: Some(device),
                }));
            }
            if mem
                .invitation
                .as_ref()
                .is_some_and(|i| i.invite_id == invite_id)
            {
                mem.invitation = None;
            } else if mem
                .candidate
                .as_ref()
                .is_some_and(|c| c.invite_id == invite_id)
            {
                mem.candidate = None;
            } else {
                return Err(Error::Revision);
            }
            Ok(Json(DecisionResult { device: None }))
        })
        .await
}

pub async fn revoke_handler(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<RevokeBody>,
) -> Result<Json<Revoked>> {
    let req = parse(body)?;
    if !valid_device_id(&id) {
        return Err(Error::Invalid);
    }
    if req.expected_generation == 0 || req.expected_generation > crate::db::MAX_SAFE as u64 {
        return Err(Error::Invalid);
    }
    let pairing = app.pairing;
    app.db
        .call(move |conn| {
            let mut mem = pairing.lock();
            let (revoked, fingerprint) = app.remote.update_binding(|| {
                let result = revoke_device(conn, &id, req.expected_generation, now_ms())?;
                let change =
                    crate::remote_http::BindingChange::Revoked(id.clone(), req.expected_generation);
                Ok((result, change))
            })?;
            mem.challenges.remove(&id);
            if let Some(fp) = fingerprint {
                let stale = mem
                    .candidate
                    .as_ref()
                    .is_some_and(|candidate| candidate.fingerprint == fp);
                if stale {
                    mem.candidate = None;
                }
            }
            Ok(Json(revoked))
        })
        .await
}

// ---------------------------------------------------------------------------
// Device-side (trusted simulation) endpoints
// ---------------------------------------------------------------------------

pub async fn device_invitation(State(app): State<App>) -> Result<Json<InvitationView>> {
    let mut mem = app.pairing.lock();
    mem.sweep(Instant::now());
    match mem.invitation.as_ref() {
        Some(invitation) => Ok(Json(InvitationView {
            invite_id: invitation.invite_id.clone(),
            expires_at: invitation.expires_at,
        })),
        None => Err(Error::Missing),
    }
}

pub async fn device_pair(
    State(app): State<App>,
    body: Body<PairBody>,
) -> Result<Json<PairAccepted>> {
    let req = parse(body)?;
    if req.invite_id.is_empty()
        || req.invite_id.len() > 64
        || !req
            .invite_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || !valid_code(&req.code)
        || !valid_platform(&req.platform)
        || !valid_name(&req.name)
        || !is_lower_hex(&req.public_key, 65)
        || !req.public_key.starts_with("04")
        || !is_lower_hex(&req.signature, 64)
    {
        return Err(Error::Invalid);
    }
    let public_key = (0..req.public_key.len() / 2)
        .map(|i| u8::from_str_radix(&req.public_key[i * 2..i * 2 + 2], 16))
        .collect::<std::result::Result<Vec<u8>, _>>()
        .map_err(|_| Error::Invalid)?;
    let signature = (0..req.signature.len() / 2)
        .map(|i| u8::from_str_radix(&req.signature[i * 2..i * 2 + 2], 16))
        .collect::<std::result::Result<Vec<u8>, _>>()
        .map_err(|_| Error::Invalid)?;
    let message = pair_message(&req.invite_id, &req.public_key, &req.platform, &req.name);
    let mut mem = app.pairing.lock();
    mem.sweep(Instant::now());
    let Some(invitation) = mem.invitation.as_ref() else {
        return Err(Error::Unauthorized);
    };
    if invitation.invite_id != req.invite_id {
        return Err(Error::Unauthorized);
    }
    if !invitation.matches_code(&req.code) {
        fail_invitation(&mut mem);
        return Err(Error::Unauthorized);
    }
    let verified = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public_key.as_slice())
        .verify(message.as_bytes(), signature.as_slice())
        .is_ok();
    if !verified {
        fail_invitation(&mut mem);
        return Err(Error::Unauthorized);
    }
    let invitation = mem.invitation.take().ok_or(Error::Unauthorized)?;
    let fingerprint = fingerprint_of(&public_key);
    let expires_at = invitation.expires_at;
    mem.candidate = Some(Candidate {
        invite_id: invitation.invite_id,
        name: req.name,
        platform: req.platform,
        public_key,
        fingerprint: fingerprint.clone(),
        expires_at,
        deadline: invitation.deadline,
    });
    Ok(Json(PairAccepted {
        status: "pending",
        fingerprint,
        expires_at,
    }))
}

pub async fn device_challenge(
    State(app): State<App>,
    body: Body<ChallengeBody>,
) -> Result<Json<ChallengeIssued>> {
    let req = parse(body)?;
    if !valid_fingerprint(&req.fingerprint) {
        return Err(Error::Invalid);
    }
    let pairing = app.pairing;
    app.db
        .call(move |conn| {
            let Some((device_id, generation)) =
                lookup_active_by_fingerprint(conn, &req.fingerprint)?
            else {
                return Err(Error::Unauthorized);
            };
            let nonce = hex_encode(&random_bytes::<32>()?);
            let now = now_ms();
            let expires_at = now.saturating_add(CHALLENGE_TTL_MS);
            let deadline = Instant::now() + Duration::from_millis(CHALLENGE_TTL_MS as u64);
            let mut mem = pairing.lock();
            mem.sweep(Instant::now());
            // One live challenge per device: a new request replaces the previous nonce.
            mem.challenges.insert(
                device_id.clone(),
                Challenge {
                    nonce: nonce.clone(),
                    generation,
                    deadline,
                },
            );
            Ok(Json(ChallengeIssued {
                device_id,
                generation,
                nonce,
                expires_at,
            }))
        })
        .await
}

fn verify_once(conn: &Connection, pairing: &Pairing, req: &ProveBody, message: &str) -> Result<()> {
    if !valid_device_id(&req.device_id)
        || req.generation == 0
        || req.generation > crate::db::MAX_SAFE as u64
        || !is_lower_hex(&req.nonce, 32)
        || !is_lower_hex(&req.signature, 64)
    {
        return Err(Error::Invalid);
    }
    let signature = (0..req.signature.len() / 2)
        .map(|i| u8::from_str_radix(&req.signature[i * 2..i * 2 + 2], 16))
        .collect::<std::result::Result<Vec<u8>, _>>()
        .map_err(|_| Error::Invalid)?;
    // An older reply must not consume a newer nonce. A matching attempt is single use
    // even if the signature is invalid. Check the binding on the same DB turn.
    let challenge = {
        let mut mem = pairing.lock();
        mem.sweep(Instant::now());
        let active = mem
            .challenges
            .get(&req.device_id)
            .ok_or(Error::Unauthorized)?;
        if !bool::from(active.nonce.as_bytes().ct_eq(req.nonce.as_bytes())) {
            return Err(Error::Unauthorized);
        }
        mem.challenges
            .remove(&req.device_id)
            .ok_or(Error::Unauthorized)?
    };
    let Some((public_key, generation)) = lookup_active_by_device(conn, &req.device_id)?
    else {
        return Err(Error::Unauthorized);
    };
    if challenge.generation != req.generation || generation != req.generation {
        return Err(Error::Unauthorized);
    }
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public_key.as_slice())
        .verify(message.as_bytes(), signature.as_slice())
        .map_err(|_| Error::Unauthorized)?;
    if challenge.expired(Instant::now()) {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

pub async fn device_prove(State(app): State<App>, body: Body<ProveBody>) -> Result<Json<Proved>> {
    let req = parse(body)?;
    let pairing = app.pairing;
    app.db
        .call(move |conn| {
            let message = prove_message(&req.device_id, req.generation, &req.nonce);
            verify_once(conn, &pairing, &req, &message)?;
            Ok(Json(Proved {
                device_id: req.device_id,
                generation: req.generation,
            }))
        })
        .await
}

// ---------------------------------------------------------------------------
// Rust unit tests (deadlines, counters, rotation, restart, rebind, revoke rollback)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn mono_in(ms: i64) -> Instant {
        if ms >= 0 {
            Instant::now() + Duration::from_millis(ms as u64)
        } else {
            Instant::now() - Duration::from_millis((-ms) as u64)
        }
    }

    fn memory_invitation(now: i64, ttl_ms: i64, code: &str) -> InviteState {
        let salt = [7u8; 16];
        InviteState {
            invite_id: "test-invite".into(),
            salt,
            digest: code_digest(&salt, code),
            failures: 0,
            expires_at: now + ttl_ms,
            deadline: mono_in(ttl_ms),
        }
    }

    fn candidate(key: &[u8], name: &str, platform: &str, ttl_ms: i64) -> Candidate {
        Candidate {
            invite_id: "test-invite".into(),
            name: name.into(),
            platform: platform.into(),
            public_key: key.to_vec(),
            fingerprint: fingerprint_of(key),
            expires_at: 1_000 + ttl_ms,
            deadline: mono_in(ttl_ms),
        }
    }

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn
    }

    #[test]
    fn code_digest_is_constant_time_and_only_matches_the_right_code() {
        let invitation = memory_invitation(1_000, INVITE_TTL_MS, "00421337");
        assert!(invitation.matches_code("00421337"));
        assert!(!invitation.matches_code("00421338"));
        assert!(!invitation.matches_code("421337"));
        assert!(!invitation.matches_code(""));
    }

    #[test]
    fn random_codes_are_always_eight_decimal_digits() {
        for _ in 0..200 {
            let code = random_code().unwrap();
            assert!(valid_code(&code));
            assert_eq!(code.len(), 8);
        }
    }

    #[test]
    fn invitation_deadline_is_enforced_on_monotonic_clock() {
        let invitation = memory_invitation(1_000, INVITE_TTL_MS, "00000000");
        assert!(!invitation.expired(mono_in(0)));
        assert!(!invitation.expired(invitation.deadline - Duration::from_millis(1)));
        assert!(invitation.expired(invitation.deadline));
        assert!(invitation.expired(mono_in(INVITE_TTL_MS + 1)));
    }

    #[test]
    fn new_invitation_replaces_old_code_and_candidate_and_failures_persist() {
        let mut mem = Memory {
            invitation: Some(memory_invitation(1_000, INVITE_TTL_MS, "12345678")),
            candidate: Some(candidate(&[1u8; 65], "Phone", "android", INVITE_TTL_MS)),
            ..Default::default()
        };
        assert!(mem.invitation.as_ref().unwrap().matches_code("12345678"));
        // Wrong codes count toward the limit and never roll back on error paths.
        for _ in 0..MAX_CODE_FAILURES - 1 {
            fail_invitation(&mut mem);
            assert!(mem.invitation.is_some());
        }
        assert_eq!(mem.invitation.as_ref().unwrap().failures, 4);
        fail_invitation(&mut mem);
        assert!(
            mem.invitation.is_none(),
            "fifth failure locks the invitation"
        );
        assert!(
            mem.candidate.is_some(),
            "candidate is independent of code failures"
        );

        mem.invitation = Some(memory_invitation(1_000, INVITE_TTL_MS, "87654321"));
        mem.candidate = None;
        mem.invitation = Some(memory_invitation(2_000, INVITE_TTL_MS, "11112222"));
        assert!(!mem.invitation.as_ref().unwrap().matches_code("87654321"));
        assert!(mem.invitation.as_ref().unwrap().matches_code("11112222"));
    }

    #[test]
    fn sweep_drops_expired_invitation_candidate_and_challenges() {
        let mut mem = Memory {
            invitation: Some(memory_invitation(1_000, INVITE_TTL_MS, "12345678")),
            candidate: Some(candidate(&[2u8; 65], "Phone", "android", INVITE_TTL_MS)),
            ..Default::default()
        };
        mem.challenges.insert(
            "device-a".into(),
            Challenge {
                nonce: "a".repeat(64),
                generation: 1,
                deadline: mono_in(CHALLENGE_TTL_MS),
            },
        );
        mem.sweep(mono_in(10));
        assert!(mem.invitation.is_some() && mem.candidate.is_some() && mem.challenges.len() == 1);
        mem.sweep(mono_in(CHALLENGE_TTL_MS + 1));
        assert!(mem.invitation.is_some() && mem.candidate.is_some());
        assert!(mem.challenges.is_empty());
        mem.sweep(mono_in(INVITE_TTL_MS + 1));
        assert!(mem.invitation.is_none());
        assert!(mem.candidate.is_none());
    }

    #[test]
    fn challenge_expiry_is_thirty_seconds_and_one_nonce_per_device() {
        let mut mem = Memory::default();
        let first = Challenge {
            nonce: "1".repeat(64),
            generation: 1,
            deadline: mono_in(CHALLENGE_TTL_MS),
        };
        mem.challenges.insert("device-a".into(), first);
        assert!(!mem.challenges["device-a"].expired(mono_in(CHALLENGE_TTL_MS - 1)));
        mem.challenges.insert(
            "device-a".into(),
            Challenge {
                nonce: "2".repeat(64),
                generation: 1,
                deadline: mono_in(CHALLENGE_TTL_MS),
            },
        );
        assert_eq!(mem.challenges.len(), 1);
        assert_eq!(mem.challenges["device-a"].nonce, "2".repeat(64));
        mem.sweep(mono_in(CHALLENGE_TTL_MS + 1));
        assert!(mem.challenges.is_empty());
    }

    #[test]
    fn pair_and_prove_messages_match_the_protocol_bytes() {
        assert_eq!(
            pair_message("invite-1", "04ab", "android", "My Phone"),
            "Tellurion/pair/v1\ninvite-1\n04ab\nandroid\nMy Phone"
        );
        assert_eq!(
            prove_message("device-1", 3, "ff00"),
            "Tellurion/prove/v1\ndevice-1\n3\nff00"
        );
    }

    #[test]
    fn name_platform_key_and_fingerprint_validation() {
        assert!(valid_name("My Phone"));
        assert!(valid_name("小鲸鱼"));
        assert!(!valid_name(""));
        assert!(!valid_name(" leading"));
        assert!(!valid_name("trailing "));
        assert!(!valid_name("   "));
        assert!(!valid_name("line\nbreak"));
        assert!(!valid_name("tab\tname"));
        assert!(!valid_name(&"x".repeat(NAME_MAX_BYTES + 1)));
        assert!(valid_name(&"x".repeat(NAME_MAX_BYTES)));
        assert!(!valid_name("evil\u{202E}txt"));
        assert!(!valid_name("bidi\u{2066}txt"));
        assert!(valid_platform("android") && valid_platform("ios") && valid_platform("ipados"));
        assert!(!valid_platform("desktop") && !valid_platform("Android"));
        assert!(valid_fingerprint(&"a".repeat(64)));
        assert!(!valid_fingerprint(&"A".repeat(64)));
        assert!(!valid_fingerprint(&"a".repeat(63)));
        let key65 = format!("04{}", "ab".repeat(64));
        assert!(is_lower_hex(&key65, 65));
        assert!(!is_lower_hex(&"04".to_string().repeat(32), 65));
    }

    #[test]
    fn first_binding_generation_one_and_active_key_cannot_bind_twice() {
        let mut conn = test_conn();
        let key = [3u8; 65];
        let first =
            confirm_device(&mut conn, &candidate(&key, "Phone", "android", 0), 500).unwrap();
        assert_eq!(first.generation, 1);
        assert!(first.id.starts_with("device-"));
        assert_eq!(first.paired_at, 500);
        let again = confirm_device(&mut conn, &candidate(&key, "Phone 2", "ios", 0), 600);
        assert!(matches!(again, Err(Error::Revision)));
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pairing WHERE revoked_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn rebind_same_revoked_key_reuses_device_id_and_bumps_generation() {
        let mut conn = test_conn();
        let key = [4u8; 65];
        let first =
            confirm_device(&mut conn, &candidate(&key, "Phone", "android", 0), 500).unwrap();
        let id = first.id.clone();
        // revoke bumps 1 -> 2
        let (revoked, fp) = revoke_device(&mut conn, &id, 1, 700).unwrap();
        assert_eq!(revoked.id, id);
        assert_eq!(revoked.generation, 2);
        assert_eq!(revoked.revoked_at, 700);
        assert_eq!(fp.as_deref(), Some(first.fingerprint.as_str()));
        // rebind reuses the same device id, updates name/platform and bumps 2 -> 3
        let rebound = confirm_device(&mut conn, &candidate(&key, "新手机", "ios", 0), 900).unwrap();
        assert_eq!(rebound.id, id);
        assert_eq!(rebound.generation, 3);
        assert_eq!(rebound.name, "新手机");
        assert_eq!(rebound.platform, "ios");
        assert_eq!(rebound.paired_at, 900);
        let (name, platform): (String, String) = conn
            .query_row(
                "SELECT name, platform FROM device WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((name.as_str(), platform.as_str()), ("新手机", "ios"));
        let (revoked_at, generation): (Option<i64>, i64) = conn
            .query_row(
                "SELECT revoked_at, generation FROM pairing WHERE device_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(revoked_at.is_none());
        assert_eq!(generation, 3);
        // 001.sql seeds the local "desktop" device; rebind must not add another device row.
        let devices: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM device WHERE id <> 'desktop'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(devices, 1, "rebind never creates a second device row");
    }

    #[test]
    fn revoke_ends_only_the_target_devices_sessions_and_grants() {
        let mut conn = test_conn();
        let (key_a, key_b) = ([5u8; 65], [6u8; 65]);
        let a = confirm_device(&mut conn, &candidate(&key_a, "A", "android", 0), 100).unwrap();
        let b = confirm_device(&mut conn, &candidate(&key_b, "B", "ios", 0), 100).unwrap();
        for (session, device) in [("sa-open", &a.id), ("sa-done", &a.id), ("sb-open", &b.id)] {
            let ended = if session == "sa-done" { Some(50) } else { None };
            conn.execute(
                "INSERT INTO remote_session(id, device_id, generation, started_at, ended_at)
                 VALUES (?1, ?2, 1, 10, ?3)",
                params![session, device, ended],
            )
            .unwrap();
        }
        for (grant, session, ended) in [
            ("ga-open", "sa-open", None),
            ("ga-done", "sa-done", Some(60)),
            ("gb-open", "sb-open", None),
        ] {
            conn.execute(
                "INSERT INTO \"grant\"(id, session_id, scope, created_at, ended_at)
                 VALUES (?1, ?2, 'view', 10, ?3)",
                params![grant, session, ended],
            )
            .unwrap();
        }
        // wrong generation or unknown device never changes anything
        assert!(matches!(
            revoke_device(&mut conn, &a.id, 2, 300),
            Err(Error::Revision)
        ));
        assert!(matches!(
            revoke_device(&mut conn, "device-missing", 1, 300),
            Err(Error::Missing)
        ));
        assert!(matches!(
            revoke_device(&mut conn, "desktop", 1, 300),
            Err(Error::Missing)
        ));
        // revoke A
        let (revoked, _) = revoke_device(&mut conn, &a.id, 1, 300).unwrap();
        assert_eq!(revoked.generation, 2);
        // A's open session and grant ended at 300; closed ones keep their timestamps
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM remote_session WHERE id = 'sa-open'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ended, Some(300));
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM remote_session WHERE id = 'sa-done'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ended, Some(50));
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM \"grant\" WHERE id = 'ga-open'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ended, Some(300));
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM \"grant\" WHERE id = 'ga-done'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ended, Some(60));
        // B stays untouched
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM remote_session WHERE id = 'sb-open'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(ended.is_none());
        let ended: Option<i64> = conn
            .query_row(
                "SELECT ended_at FROM \"grant\" WHERE id = 'gb-open'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(ended.is_none());
        let (revoked_at, generation): (Option<i64>, i64) = conn
            .query_row(
                "SELECT revoked_at, generation FROM pairing WHERE device_id = ?1",
                params![b.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(revoked_at.is_none());
        assert_eq!(generation, 1);
        // second revoke of A is stale, not silently accepted
        assert!(matches!(
            revoke_device(&mut conn, &a.id, 1, 400),
            Err(Error::Revision)
        ));
        assert!(matches!(
            revoke_device(&mut conn, &a.id, 2, 400),
            Err(Error::Revision)
        ));
    }

    #[test]
    fn failed_revoke_transaction_rolls_back_all_changes() {
        let mut conn = test_conn();
        let key = [7u8; 65];
        let a = confirm_device(&mut conn, &candidate(&key, "A", "android", 0), 100).unwrap();
        conn.execute(
            "INSERT INTO remote_session(id, device_id, generation, started_at, ended_at)
             VALUES ('sa', ?1, 1, 10, NULL)",
            params![a.id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO \"grant\"(id, session_id, scope, created_at, ended_at)
             VALUES ('ga', 'sa', 'view', 10, NULL)",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_session BEFORE UPDATE ON remote_session
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .unwrap();
        let result = revoke_device(&mut conn, &a.id, 1, 300);
        assert!(matches!(result, Err(Error::Storage)));
        let (revoked_at, generation): (Option<i64>, i64) = conn
            .query_row(
                "SELECT revoked_at, generation FROM pairing WHERE device_id = ?1",
                params![a.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(revoked_at.is_none());
        assert_eq!(generation, 1);
        let ended: Option<i64> = conn
            .query_row("SELECT ended_at FROM \"grant\" WHERE id = 'ga'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(ended.is_none());
        conn.execute_batch("DROP TRIGGER fail_session;").unwrap();
        let (revoked, _) = revoke_device(&mut conn, &a.id, 1, 400).unwrap();
        assert_eq!(revoked.generation, 2);
    }

    #[test]
    fn restart_clears_memory_but_keeps_bindings_in_the_database() {
        let mut conn = test_conn();
        let key = [8u8; 65];
        let device = confirm_device(&mut conn, &candidate(&key, "A", "android", 0), 100).unwrap();
        conn.execute(
            "INSERT INTO remote_session VALUES ('live',?1,1,100,NULL)",
            [&device.id],
        )
        .unwrap();
        conn.execute_batch(
            r#"INSERT INTO "grant" VALUES ('live-control','live','control',100,NULL);
               INSERT INTO "grant" VALUES ('finished','live','screen',100,123);"#,
        )
        .unwrap();
        recover(&mut conn).unwrap();
        let ended: (i64, i64, i64) = conn
            .query_row(
                r#"SELECT s.ended_at,g.ended_at,h.ended_at FROM remote_session s
                   JOIN "grant" g ON g.session_id=s.id AND g.id='live-control'
                   JOIN "grant" h ON h.session_id=s.id AND h.id='finished'"#,
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(ended.0 > 0 && ended.0 == ended.1);
        assert_eq!(ended.2, 123);
        let old = Pairing::new();
        {
            let mut mem = old.lock();
            mem.invitation = Some(memory_invitation(1_000, INVITE_TTL_MS, "12345678"));
            mem.candidate = Some(candidate(&key, "A", "android", INVITE_TTL_MS));
            mem.challenges.insert(
                device.id.clone(),
                Challenge {
                    nonce: "b".repeat(64),
                    generation: device.generation,
                    deadline: mono_in(CHALLENGE_TTL_MS),
                },
            );
        }
        let restarted = Pairing::new();
        let mem = restarted.lock();
        assert!(mem.invitation.is_none());
        assert!(mem.candidate.is_none());
        assert!(mem.challenges.is_empty());
        drop(mem);
        // the binding and its fingerprint lookup survive
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT device_id, generation FROM pairing WHERE fingerprint = ?1 AND revoked_at IS NULL",
                params![fingerprint_of(&key)],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .unwrap();
        assert_eq!(row, Some((device.id, 1)));
    }

    // S27 cross-language fixture: signatures made by the phone side (WebCrypto, P-256 ECDSA /
    // SHA-256, raw 64-byte r||s) must verify with the exact ring check the device_pair and
    // device_prove handlers use, and changing one character must fail. The service verifies
    // inline with UnparsedPublicKey (no separate helper exists), so this uses the same call.
    #[test]
    fn device_pairing_fixture_verifies_and_tampering_fails() {
        fn hex_bytes(value: &str) -> Vec<u8> {
            assert!(value.len().is_multiple_of(2), "odd hex length");
            (0..value.len() / 2)
                .map(|i| u8::from_str_radix(&value[i * 2..i * 2 + 2], 16).expect("hex digit"))
                .collect()
        }
        fn verifies(public_key: &[u8], message: &str, signature: &str) -> bool {
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public_key)
                .verify(message.as_bytes(), &hex_bytes(signature))
                .is_ok()
        }

        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../protocol/fixtures/device-pairing-v1.json"
        ))
        .expect("fixture JSON");
        assert_eq!(fixture["version"].as_u64(), Some(1));
        let public_key_hex = fixture["publicKey"].as_str().expect("publicKey");
        assert!(is_lower_hex(public_key_hex, 65));
        assert!(public_key_hex.starts_with("04"));
        let public_key = hex_bytes(public_key_hex);
        assert_eq!(public_key.len(), 65);
        assert_eq!(
            fingerprint_of(&public_key),
            fixture["fingerprint"].as_str().expect("fingerprint")
        );

        let pair = &fixture["pair"];
        let invite_id = pair["inviteId"].as_str().expect("pair.inviteId");
        let platform = pair["platform"].as_str().expect("pair.platform");
        let name = pair["name"].as_str().expect("pair.name");
        let pair_sig = pair["signature"].as_str().expect("pair.signature");
        assert!(is_lower_hex(pair_sig, 64));
        let pair_msg = pair_message(invite_id, public_key_hex, platform, name);
        assert_eq!(pair_msg, pair["message"].as_str().expect("pair.message"));
        assert!(
            verifies(&public_key, &pair_msg, pair_sig),
            "pair signature must verify"
        );

        // Changing one character of the signed text must fail verification.
        let mut tampered_chars: Vec<char> = pair_msg.chars().collect();
        tampered_chars[0] = if tampered_chars[0] == 'X' { 'Y' } else { 'X' };
        let tampered_pair: String = tampered_chars.into_iter().collect();
        assert_ne!(tampered_pair, pair_msg);
        assert!(!verifies(&public_key, &tampered_pair, pair_sig));
        // Changing one hex digit of the signature must fail too.
        let mut tampered_sig = pair_sig.to_string();
        let first = if tampered_sig.starts_with('0') {
            '1'
        } else {
            '0'
        };
        tampered_sig.replace_range(0..1, &first.to_string());
        assert_ne!(tampered_sig, pair_sig);
        assert!(!verifies(&public_key, &pair_msg, &tampered_sig));

        let prove = &fixture["prove"];
        let device_id = prove["deviceId"].as_str().expect("prove.deviceId");
        let generation = prove["generation"].as_u64().expect("prove.generation");
        let nonce = prove["nonce"].as_str().expect("prove.nonce");
        let prove_sig = prove["signature"].as_str().expect("prove.signature");
        assert!(is_lower_hex(prove_sig, 64));
        let prove_msg = prove_message(device_id, generation, nonce);
        assert_eq!(prove_msg, prove["message"].as_str().expect("prove.message"));
        assert!(
            verifies(&public_key, &prove_msg, prove_sig),
            "prove signature must verify"
        );

        // The same signature over a message with the generation bumped by one must fail.
        let wrong_generation = prove_message(device_id, generation + 1, nonce);
        assert_ne!(wrong_generation, prove_msg);
        assert!(!verifies(&public_key, &wrong_generation, prove_sig));
    }
}
