//! Remote-session authorization state machine. The local service owns one instance.
//!
//! A single in-memory state machine owns every remote viewing / control decision. Nothing
//! here opens sockets, reads real windows, devices, input or profile data, performs network
//! lookups, logs context, or touches the database. The trusted transport adapter supplies
//! local connection ids, the paired device identity + pairing generation and the connection
//! liveness; the host calls the local computer-side operations. Requests never carry a
//! self-reported identity, generation or authorization result.
//!
//! Rules implemented from `protocol/remote-session.md`:
//!
//! * Global single pending prompt and single viewing session; a card lives 30 seconds
//!   (`now >= deadline` expires it, including on snapshot/decision reads) and resending the
//!   same kind on the same connection returns the same card without renewing it.
//! * Each connection may prompt at most once per kind (`view` / `control`). Busy rejections
//!   do not consume that single use; denied, expired or taken-back cards do.
//! * Control is only requested from the original viewing connection/device/generation/
//!   session, and is re-checked when the host decides.
//! * One input ownership slot shared with AI tasks: idle, an AI task or a remote session.
//!   Viewing never holds it. Pending control cards are cancelled immediately when AI takes
//!   the slot first.
//! * Every invalidation returns an explicit, session-bound [`CleanupOrder`]; new input
//!   handover (AI acquire, remote control request/approval) stays blocked until the host
//!   confirms cleanup with [`RemoteSessions::finish_cleanup`]. Old confirmations never
//!   unlock a newer session.
//! * Batches arrive only as an already-validated summary (`session id`, `seq`, event count,
//!   validation result). Rust re-checks identity, holder, sequence continuity, 1..=64 events
//!   and the JS safe-integer range; a gap or corrupt batch from the current controller
//!   revokes control and emits cleanup, while duplicates/foreign/old-session batches are
//!   dropped without affecting the current session.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

// Retain recent diagnostics for duplicate local callbacks, never as authority.
const RECENT_HISTORY: usize = 64;

/// Lifetime of one pending request card, in milliseconds on the caller-provided clock.
pub const REQUEST_TTL_MS: u64 = 30_000;

/// Largest batch the touchpad validator forwards to Rust.
pub const MAX_BATCH_EVENTS: usize = 64;

/// Largest integer JavaScript represents exactly (`Number.MAX_SAFE_INTEGER`).
pub const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// What the phone asks for: viewing only, or viewing plus pointer control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteAsk {
    View,
    Control,
}

/// One pending prompt shown on the computer (protocol `RemoteRequest`, camelCase JSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRequestSnapshot {
    pub id: String,
    pub device_id: String,
    pub device_name: String,
    pub kind: RemoteAsk,
    pub expires_at: u64,
}

/// The single active viewing (and optionally controlling) session (protocol `RemoteSession`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionSnapshot {
    pub id: String,
    pub device_id: String,
    pub device_name: String,
    pub started_at: u64,
    pub control: bool,
}

/// Whole computer-side snapshot (protocol `RemoteState`, camelCase JSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStateSnapshot {
    pub requests: Vec<RemoteRequestSnapshot>,
    pub session: Option<RemoteSessionSnapshot>,
}

/// Fixed error enum. No variant carries identity, generation, request data or other context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteError {
    /// The local connection id was never created by this state machine.
    UnknownConnection,
    /// The connection was closed (disconnect / transport failure) or its device is gone.
    ConnectionClosed,
    /// The device pairing generation no longer matches the connection's generation.
    StaleGeneration,
    /// The device binding was revoked.
    DeviceRevoked,
    /// Another pending request/session exists, the input slot is held, or the target
    /// already controls / is already viewing.
    Busy,
    /// This connection already used its single prompt card for this kind.
    AttemptUsed,
    /// Input handover is blocked until the outstanding cleanup is confirmed.
    CleanupPending,
    /// No matching request/session/device exists (includes old or already consumed ids).
    NotFound,
    /// The pending request reached its 30 second deadline.
    Expired,
    /// Control was requested by a connection that is not the active viewing session.
    NotViewing,
    /// A batch arrived without an active control grant on that connection.
    NotControlling,
    /// A batch (or decision) references a different/old session or connection.
    StaleSession,
    /// The cleanup id is unknown or was superseded by a newer cleanup order.
    UnknownCleanup,
    /// The caller is not the current input owner (old task/session release).
    NotHolder,
    /// Empty device/task id or an invalid binding value.
    InvalidInput,
}

/// Locally allocated connection generation. Never accepted from a request body.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ConnectionId(pub(crate) uuid::Uuid);

/// Only the monotonic sample participates in authorization. UTC is for the UI.
#[derive(Debug, Clone, Copy)]
pub struct ClockSample {
    pub monotonic_ms: u64,
    pub unix_ms: u64,
}

/// Service-side unique id generator for request, session and cleanup ids. The injected
/// implementation must never repeat ids across restarts (for example UUID v4 values).
pub trait IdSource {
    fn next_request_id(&mut self) -> String;
    fn next_session_id(&mut self) -> String;
    fn next_cleanup_id(&mut self) -> String;
}

/// Default production id source using random UUID v4 values.
#[derive(Debug, Default, Clone, Copy)]
pub struct UuidIds;

impl IdSource for UuidIds {
    fn next_request_id(&mut self) -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn next_session_id(&mut self) -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn next_cleanup_id(&mut self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}

/// Result of a host-side decision. Only the local host may call `decide`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The host refused the card; no session/control was created.
    Denied,
    /// Viewing session created (control stays false).
    ViewGranted(RemoteSessionSnapshot),
    /// Existing viewing session kept its id and startedAt; control is now granted.
    ControlGranted(RemoteSessionSnapshot),
}

/// Explicit, idempotent cleanup actions the host must execute and confirm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupActions {
    /// Dismiss the pending request card (if one was tied to the invalidated state).
    pub cancel_pending_request: bool,
    /// Clear the host input queue of queued pointer batches.
    pub clear_input_queue: bool,
    /// Release every key and mouse button this session may still hold.
    pub release_pointer: bool,
    /// Stop capture, tracks and the view channel.
    pub stop_view: bool,
}

impl CleanupActions {
    pub const NONE: Self = Self {
        cancel_pending_request: false,
        clear_input_queue: false,
        release_pointer: false,
        stop_view: false,
    };

    pub const ALL: Self = Self {
        cancel_pending_request: true,
        clear_input_queue: true,
        release_pointer: true,
        stop_view: true,
    };

    fn union(self, other: Self) -> Self {
        Self {
            cancel_pending_request: self.cancel_pending_request || other.cancel_pending_request,
            clear_input_queue: self.clear_input_queue || other.clear_input_queue,
            release_pointer: self.release_pointer || other.release_pointer,
            stop_view: self.stop_view || other.stop_view,
        }
    }
}

/// Session-bound cleanup instruction returned to the host. The host executes every set
/// action (each one is repeatable; a failure of one still runs the others) and then calls
/// [`RemoteSessions::finish_cleanup`] with `cleanup_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupOrder {
    pub cleanup_id: String,
    /// Original session id, or `None` when only a pending view card was cancelled.
    pub session_id: Option<String>,
    pub actions: CleanupActions,
}

/// Outcome of an AI attempt to take the input ownership slot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiGrant {
    /// A task may be restarted under the same name.
    pub instance: uuid::Uuid,
    /// Cleanup order emitted when a pending control card was cancelled by this acquisition.
    pub cleanup: Option<CleanupOrder>,
}

/// S407: the phone-facing view of one connection.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionState {
    pub asking: Option<RemoteAsk>,
    pub used_view: bool,
    pub used_control: bool,
    pub session_id: Option<String>,
    pub control: bool,
}

/// Already-validated batch summary forwarded by the host (no pointer parsing here).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BatchSummary<'a> {
    pub session_id: &'a str,
    pub seq: u64,
    pub event_count: usize,
    pub valid: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchRevokeReason {
    /// The current controller skipped a sequence number.
    Gap,
    /// The current controller's summary failed validation (invalid flag, empty/oversized
    /// event count, zero or out-of-range sequence number).
    Corrupt,
}

/// Result of `approve_batch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchApproval {
    /// The batch is approved and consumed this sequence number exactly once.
    Approved { seq: u64, event_count: usize },
    /// Duplicate or old sequence number (replayed/queued while valid); dropped silently.
    Duplicate,
    /// The current controller lost control; execute and confirm the attached cleanup.
    ControlRevoked {
        reason: BatchRevokeReason,
        cleanup: CleanupOrder,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputHolder {
    Idle,
    Ai,
    Remote,
}

struct PendingRequest {
    deadline: u64,
    id: String,
    kind: RemoteAsk,
    connection: ConnectionId,
    device_id: String,
    device_name: String,
    expires_at: u64,
}

impl PendingRequest {
    fn snapshot(&self) -> RemoteRequestSnapshot {
        RemoteRequestSnapshot {
            id: self.id.clone(),
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            kind: self.kind,
            expires_at: self.expires_at,
        }
    }
}

struct ActiveSession {
    id: String,
    connection: ConnectionId,
    device_id: String,
    device_name: String,
    started_at: u64,
    control: bool,
    next_seq: u64,
}

impl ActiveSession {
    fn snapshot(&self) -> RemoteSessionSnapshot {
        RemoteSessionSnapshot {
            id: self.id.clone(),
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            started_at: self.started_at,
            control: self.control,
        }
    }
}

struct ConnectionRecord {
    device_id: String,
    device_name: String,
    generation: u64,
    alive: bool,
    used_view: bool,
    used_control: bool,
}

struct DeviceRecord {
    generation: u64,
    revoked: bool,
}

/// Single-threaded remote-session state machine. Every method takes `&mut self`, so one
/// operation is checked and applied serially. Bare timestamps are monotonic milliseconds.
pub struct RemoteSessions<I: IdSource> {
    ids: I,
    devices: HashMap<String, DeviceRecord>,
    connections: HashMap<ConnectionId, ConnectionRecord>,
    pending: Option<PendingRequest>,
    session: Option<ActiveSession>,
    input_owner: InputHolder,
    ai_owner: Option<(String, uuid::Uuid)>,
    remote_session_id: Option<String>,
    pending_cleanup: Option<CleanupOrder>,
    completed_cleanups: VecDeque<String>,
}

impl<I: IdSource> RemoteSessions<I> {
    pub fn new(ids: I) -> Self {
        Self {
            ids,
            devices: HashMap::new(),
            connections: HashMap::new(),
            pending: None,
            session: None,
            input_owner: InputHolder::Idle,
            ai_owner: None,
            remote_session_id: None,
            pending_cleanup: None,
            completed_cleanups: VecDeque::new(),
        }
    }

    /// Trusted adapter reports the paired device registration + generation and opens a
    /// fresh local connection. Every new connection starts without any permission and
    /// without any consumed card attempts.
    pub fn open_connection(
        &mut self,
        device_id: &str,
        device_name: &str,
        generation: u64,
    ) -> Result<ConnectionId, RemoteError> {
        if device_id.is_empty() || device_name.is_empty() || generation == 0 {
            return Err(RemoteError::InvalidInput);
        }
        match self.devices.get_mut(device_id) {
            Some(device) => {
                if device.revoked {
                    return Err(RemoteError::DeviceRevoked);
                }
                if device.generation != generation {
                    return Err(RemoteError::StaleGeneration);
                }
            }
            None => {
                self.devices.insert(
                    device_id.to_string(),
                    DeviceRecord {
                        generation,
                        revoked: false,
                    },
                );
            }
        }
        if self.connections.len() >= RECENT_HISTORY {
            self.connections.retain(|_, record| record.alive);
        }
        let id = ConnectionId(uuid::Uuid::new_v4());
        self.connections.insert(
            id,
            ConnectionRecord {
                device_id: device_id.to_string(),
                device_name: device_name.to_string(),
                generation,
                alive: true,
                used_view: false,
                used_control: false,
            },
        );
        Ok(id)
    }

    /// Request view (or resend the same pending view card on the same connection).
    pub fn apply_view(
        &mut self,
        conn: ConnectionId,
        now: impl Into<ClockSample>,
    ) -> Result<RemoteRequestSnapshot, RemoteError> {
        self.request(conn, RemoteAsk::View, now)
    }

    /// Request control (or resend the same pending control card on the same connection).
    pub fn apply_control(
        &mut self,
        conn: ConnectionId,
        now: impl Into<ClockSample>,
    ) -> Result<RemoteRequestSnapshot, RemoteError> {
        self.request(conn, RemoteAsk::Control, now)
    }

    /// Request a card of either kind. Only the local connection id is accepted; identity,
    /// generation and device name come from the trusted connection record.
    pub fn request(
        &mut self,
        conn: ConnectionId,
        kind: RemoteAsk,
        now: impl Into<ClockSample>,
    ) -> Result<RemoteRequestSnapshot, RemoteError> {
        let now = now.into();
        let _ = self.expire_pending(now.monotonic_ms);
        let (device_id, device_name) = {
            let record = self.check_connection(conn)?;
            (record.device_id.clone(), record.device_name.clone())
        };
        if let Some(pending) = &self.pending {
            if pending.connection == conn && pending.kind == kind {
                return Ok(pending.snapshot());
            }
            return Err(RemoteError::Busy);
        }
        match kind {
            RemoteAsk::View => {
                if self.session.is_some() {
                    return Err(RemoteError::Busy);
                }
                let record = self
                    .connections
                    .get(&conn)
                    .ok_or(RemoteError::UnknownConnection)?;
                if record.used_view {
                    return Err(RemoteError::AttemptUsed);
                }
                // Never merge two different sessions' stop orders under one id.
                if self.pending_cleanup.is_some() {
                    return Err(RemoteError::CleanupPending);
                }
            }
            RemoteAsk::Control => {
                let Some(session) = &self.session else {
                    return Err(RemoteError::NotViewing);
                };
                if session.connection != conn {
                    return Err(RemoteError::NotViewing);
                }
                if session.control {
                    return Err(RemoteError::Busy);
                }
                let record = self
                    .connections
                    .get(&conn)
                    .ok_or(RemoteError::UnknownConnection)?;
                if record.used_control {
                    return Err(RemoteError::AttemptUsed);
                }
                if self.pending_cleanup.is_some() {
                    return Err(RemoteError::CleanupPending);
                }
                if self.input_owner != InputHolder::Idle {
                    return Err(RemoteError::Busy);
                }
            }
        }
        let id = self.ids.next_request_id();
        let deadline = now
            .monotonic_ms
            .checked_add(REQUEST_TTL_MS)
            .ok_or(RemoteError::InvalidInput)?;
        let expires_at = now
            .unix_ms
            .checked_add(REQUEST_TTL_MS)
            .filter(|v| *v <= JS_MAX_SAFE_INTEGER)
            .ok_or(RemoteError::InvalidInput)?;
        let pending = PendingRequest {
            deadline,
            id,
            kind,
            connection: conn,
            device_id,
            device_name,
            expires_at,
        };
        let record = self
            .connections
            .get_mut(&conn)
            .ok_or(RemoteError::UnknownConnection)?;
        match kind {
            RemoteAsk::View => record.used_view = true,
            RemoteAsk::Control => record.used_control = true,
        }
        let snapshot = pending.snapshot();
        self.pending = Some(pending);
        Ok(snapshot)
    }

    /// Host side decision for a pending card. Only the local host calls this; the phone
    /// never decides. Re-checks expiry, the connection's identity/current generation and
    /// (for control) every viewing-session and input-ownership condition.
    pub fn decide(
        &mut self,
        request_id: &str,
        allow: bool,
        now: impl Into<ClockSample>,
    ) -> Result<Decision, RemoteError> {
        let now = now.into();
        let Some(pending) = &self.pending else {
            return Err(RemoteError::NotFound);
        };
        if pending.id != request_id {
            return Err(RemoteError::NotFound);
        }
        if now.monotonic_ms >= pending.deadline {
            self.pending = None;
            return Err(RemoteError::Expired);
        }
        let connection = pending.connection;
        if let Err(error) = self.check_connection(connection) {
            self.pending = None;
            return Err(error);
        }
        let pending = self.pending.take().expect("pending request checked above");
        if !allow {
            return Ok(Decision::Denied);
        }
        match pending.kind {
            RemoteAsk::View => {
                if self.session.is_some() {
                    return Err(RemoteError::Busy);
                }
                let session = ActiveSession {
                    id: self.ids.next_session_id(),
                    connection: pending.connection,
                    device_id: pending.device_id.clone(),
                    device_name: pending.device_name.clone(),
                    started_at: now.unix_ms,
                    control: false,
                    next_seq: 1,
                };
                let snapshot = session.snapshot();
                self.session = Some(session);
                Ok(Decision::ViewGranted(snapshot))
            }
            RemoteAsk::Control => {
                let Some(session) = self.session.as_mut() else {
                    return Err(RemoteError::NotViewing);
                };
                if session.connection != pending.connection {
                    return Err(RemoteError::NotViewing);
                }
                if session.control {
                    return Err(RemoteError::Busy);
                }
                if self.pending_cleanup.is_some() {
                    return Err(RemoteError::CleanupPending);
                }
                if self.input_owner != InputHolder::Idle {
                    return Err(RemoteError::Busy);
                }
                session.control = true;
                let snapshot = session.snapshot();
                let session_id = session.id.clone();
                self.input_owner = InputHolder::Remote;
                self.remote_session_id = Some(session_id);
                Ok(Decision::ControlGranted(snapshot))
            }
        }
    }

    /// Current state for the computer-side UI. Expired cards are removed before reading.
    pub fn snapshot(&mut self, now: u64) -> RemoteStateSnapshot {
        let _ = self.expire_pending(now);
        let requests = self
            .pending
            .as_ref()
            .map(PendingRequest::snapshot)
            .into_iter()
            .collect();
        let session = self.session.as_ref().map(ActiveSession::snapshot);
        RemoteStateSnapshot { requests, session }
    }

    /// Expire the pending card if `now >= deadline`. Returns the expired card snapshot.
    pub fn expire(&mut self, now: u64) -> Option<RemoteRequestSnapshot> {
        self.expire_pending(now).map(|p| p.snapshot())
    }

    /// Local take-back (computer button, physical mouse movement or Esc): cancels any
    /// pending control card and any granted control, keeps the viewing session. Returns
    /// `Ok(None)` when there is nothing to take back.
    pub fn take_back(
        &mut self,
        session_id: &str,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        let _ = self.expire_pending(now);
        let Some(session) = &self.session else {
            return Err(RemoteError::NotFound);
        };
        if session.id != session_id {
            return Err(RemoteError::NotFound);
        }
        let connection = session.connection;
        let had_control = session.control;
        let pending_control = matches!(
            &self.pending,
            Some(p) if p.kind == RemoteAsk::Control && p.connection == connection
        );
        if !had_control && !pending_control {
            return Ok(None);
        }
        if pending_control {
            self.pending = None;
        }
        let sid = session_id.to_string();
        if had_control {
            if let Some(session) = self.session.as_mut() {
                session.control = false;
            }
            self.release_remote_input(&sid);
        }
        let actions = CleanupActions {
            cancel_pending_request: pending_control,
            clear_input_queue: had_control || pending_control,
            release_pointer: had_control,
            stop_view: false,
        };
        Ok(Some(self.issue_cleanup(Some(sid), actions)))
    }

    /// S407: what one phone connection may know about itself. Another device's card or
    /// session is never described; a dead or stale connection is an error.
    pub fn connection_state(
        &mut self,
        conn: ConnectionId,
        now: u64,
    ) -> Result<ConnectionState, RemoteError> {
        let _ = self.expire_pending(now);
        let record = self.check_connection(conn)?;
        let (used_view, used_control) = (record.used_view, record.used_control);
        let session = self.session.as_ref().filter(|s| s.connection == conn);
        Ok(ConnectionState {
            asking: self
                .pending
                .as_ref()
                .filter(|p| p.connection == conn)
                .map(|p| p.kind),
            used_view,
            used_control,
            session_id: session.map(|s| s.id.clone()),
            control: session.is_some_and(|s| s.control),
        })
    }

    /// The phone hands control back itself; viewing stays. Same cleanup as a local take-back.
    pub fn give_back(
        &mut self,
        conn: ConnectionId,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        self.check_connection(conn)?;
        let id = self
            .session
            .as_ref()
            .filter(|s| s.connection == conn)
            .map(|s| s.id.clone())
            .ok_or(RemoteError::NotViewing)?;
        self.take_back(&id, now)
    }

    /// Local stop: clears related requests, control and viewing session. Always asks the
    /// host to execute the full cleanup set.
    pub fn stop(&mut self, session_id: &str, now: u64) -> Result<CleanupOrder, RemoteError> {
        let _ = self.expire_pending(now);
        let Some(session) = &self.session else {
            return Err(RemoteError::NotFound);
        };
        if session.id != session_id {
            return Err(RemoteError::NotFound);
        }
        let sid = session.id.clone();
        let connection = session.connection;
        if matches!(&self.pending, Some(p) if p.connection == connection) {
            self.pending = None;
        }
        self.session = None;
        self.release_remote_input(&sid);
        Ok(self.issue_cleanup(Some(sid), CleanupActions::ALL))
    }

    /// The matching connection disconnected. Clears only state belonging to that connection.
    pub fn disconnect(
        &mut self,
        conn: ConnectionId,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        let _ = self.expire_pending(now);
        let Some(record) = self.connections.get_mut(&conn) else {
            return Err(RemoteError::UnknownConnection);
        };
        if !record.alive {
            return Ok(None);
        }
        record.alive = false;
        Ok(self.drop_state_for_connection(conn))
    }

    /// Trusted transport reported a failed channel verification: identical to a disconnect
    /// for authorization purposes.
    pub fn transport_failed(
        &mut self,
        conn: ConnectionId,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        self.disconnect(conn, now)
    }

    /// Device binding revoked (S14 transaction reports it locally). Kills every connection
    /// of that device and clears its request/control/view state.
    pub fn revoke_device(
        &mut self,
        device_id: &str,
        expected_generation: u64,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        let _ = self.expire_pending(now);
        let Some(device) = self.devices.get_mut(device_id) else {
            return Err(RemoteError::NotFound);
        };
        if device.generation != expected_generation {
            return Err(RemoteError::StaleGeneration);
        }
        device.revoked = true;
        Ok(self.drop_state_for_device(device_id))
    }

    /// Device re-paired / rebound with a newer generation. Old connections and their state
    /// become stale; a fresh connection with the new generation starts without permission.
    pub fn rebind_device(
        &mut self,
        device_id: &str,
        new_generation: u64,
        now: u64,
    ) -> Result<Option<CleanupOrder>, RemoteError> {
        let _ = self.expire_pending(now);
        let Some(device) = self.devices.get_mut(device_id) else {
            return Err(RemoteError::NotFound);
        };
        if new_generation <= device.generation {
            return Err(RemoteError::StaleGeneration);
        }
        device.generation = new_generation;
        device.revoked = false;
        Ok(self.drop_state_for_device(device_id))
    }

    /// AI task asks for the single input ownership slot. Succeeds only while the slot is
    /// idle, no cleanup is outstanding and no remote session is controlling. If a remote
    /// control card is pending, it is cancelled immediately and its cleanup is returned.
    pub fn acquire_ai(&mut self, task_id: &str, now: u64) -> Result<AiGrant, RemoteError> {
        if task_id.is_empty() {
            return Err(RemoteError::InvalidInput);
        }
        let _ = self.expire_pending(now);
        if self.input_owner != InputHolder::Idle {
            return Err(RemoteError::Busy);
        }
        if self.pending_cleanup.is_some() {
            return Err(RemoteError::CleanupPending);
        }
        let mut cleanup = None;
        if matches!(&self.pending, Some(p) if p.kind == RemoteAsk::Control) {
            let session_id = self.session.as_ref().map(|s| s.id.clone());
            self.pending = None;
            cleanup = Some(self.issue_cleanup(
                session_id,
                CleanupActions {
                    cancel_pending_request: true,
                    ..CleanupActions::NONE
                },
            ));
        }
        self.input_owner = InputHolder::Ai;
        let instance = uuid::Uuid::new_v4();
        self.ai_owner = Some((task_id.to_string(), instance));
        Ok(AiGrant { instance, cleanup })
    }

    /// Release the input slot only if `task_id` is the current AI holder. An old release
    /// can never affect a newer holder.
    pub fn release_ai(&mut self, task_id: &str, instance: uuid::Uuid) -> Result<(), RemoteError> {
        if self.input_owner == InputHolder::Ai
            && self
                .ai_owner
                .as_ref()
                .is_some_and(|(task, token)| task == task_id && *token == instance)
        {
            self.input_owner = InputHolder::Idle;
            self.ai_owner = None;
            return Ok(());
        }
        Err(RemoteError::NotHolder)
    }

    /// Recheck the original queue entry when dispatching an approved batch.
    /// This does not replace the host's own immediate stop check.
    pub fn control_live(&self, conn: ConnectionId, session_id: &str) -> bool {
        self.check_connection(conn).is_ok()
            && self.input_owner == InputHolder::Remote
            && self.remote_session_id.as_deref() == Some(session_id)
            && self
                .session
                .as_ref()
                .is_some_and(|s| s.connection == conn && s.id == session_id && s.control)
    }

    /// Approve or drop one already-validated batch summary from the connection that the
    /// transport layer identified. Only the current controlling session's own connection
    /// consumes a sequence number.
    pub fn approve_batch(
        &mut self,
        conn: ConnectionId,
        batch: &BatchSummary<'_>,
        now: u64,
    ) -> Result<BatchApproval, RemoteError> {
        let _ = self.expire_pending(now);
        self.check_connection(conn)?;
        let session = self.session.as_ref().ok_or(RemoteError::NotControlling)?;
        if session.id != batch.session_id || session.connection != conn {
            return Err(RemoteError::StaleSession);
        }
        if !self.control_live(conn, batch.session_id) {
            return Err(RemoteError::NotControlling);
        }
        let next_seq = session.next_seq;
        if batch.seq > 0 && batch.seq < next_seq {
            return Ok(BatchApproval::Duplicate);
        }
        let corrupt = !batch.valid
            || batch.event_count == 0
            || batch.event_count > MAX_BATCH_EVENTS
            || batch.seq == 0
            || batch.seq > JS_MAX_SAFE_INTEGER;
        if corrupt {
            let cleanup = self.revoke_remote_control();
            return Ok(BatchApproval::ControlRevoked {
                reason: BatchRevokeReason::Corrupt,
                cleanup,
            });
        }
        if batch.seq > next_seq {
            let cleanup = self.revoke_remote_control();
            return Ok(BatchApproval::ControlRevoked {
                reason: BatchRevokeReason::Gap,
                cleanup,
            });
        }
        if let Some(session) = self.session.as_mut() {
            session.next_seq = batch.seq + 1;
        }
        Ok(BatchApproval::Approved {
            seq: batch.seq,
            event_count: batch.event_count,
        })
    }

    /// Host confirms that the cleanup order identified by `cleanup_id` has been executed.
    /// Repeating a recent confirmation is a harmless no-op; superseded or unknown ids
    /// are rejected and never unlock anything.
    pub fn finish_cleanup(&mut self, cleanup_id: &str) -> Result<(), RemoteError> {
        if matches!(&self.pending_cleanup, Some(order) if order.cleanup_id == cleanup_id) {
            let order = self.pending_cleanup.take().expect("checked above");
            if self.completed_cleanups.len() >= RECENT_HISTORY {
                self.completed_cleanups.pop_front();
            }
            self.completed_cleanups.push_back(order.cleanup_id);
            return Ok(());
        }
        if self.completed_cleanups.iter().any(|id| id == cleanup_id) {
            return Ok(());
        }
        Err(RemoteError::UnknownCleanup)
    }

    /// Current outstanding cleanup order, if any (useful for host display/tests).
    pub fn pending_cleanup(&self) -> Option<&CleanupOrder> {
        self.pending_cleanup.as_ref()
    }

    // -----------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------

    fn expire_pending(&mut self, now: u64) -> Option<PendingRequest> {
        let expired = matches!(&self.pending, Some(p) if now >= p.deadline);
        if expired { self.pending.take() } else { None }
    }

    fn check_connection(&self, conn: ConnectionId) -> Result<&ConnectionRecord, RemoteError> {
        let record = self
            .connections
            .get(&conn)
            .ok_or(RemoteError::UnknownConnection)?;
        let device = self
            .devices
            .get(&record.device_id)
            .ok_or(RemoteError::UnknownConnection)?;
        if device.revoked {
            return Err(RemoteError::DeviceRevoked);
        }
        if record.generation != device.generation {
            return Err(RemoteError::StaleGeneration);
        }
        if !record.alive {
            return Err(RemoteError::ConnectionClosed);
        }
        Ok(record)
    }

    fn release_remote_input(&mut self, session_id: &str) {
        if self.input_owner == InputHolder::Remote
            && self.remote_session_id.as_deref() == Some(session_id)
        {
            self.input_owner = InputHolder::Idle;
            self.remote_session_id = None;
        }
    }

    fn revoke_remote_control(&mut self) -> CleanupOrder {
        let mut session_id = None;
        if let Some(session) = self.session.as_mut() {
            session.control = false;
            session_id = Some(session.id.clone());
        }
        if let Some(id) = &session_id {
            self.release_remote_input(id);
        }
        let actions = CleanupActions {
            cancel_pending_request: false,
            clear_input_queue: true,
            release_pointer: true,
            stop_view: false,
        };
        self.issue_cleanup(session_id, actions)
    }

    fn drop_state_for_connection(&mut self, conn: ConnectionId) -> Option<CleanupOrder> {
        let mut actions = CleanupActions::NONE;
        let mut session_id = None;
        let mut touched = false;
        if matches!(&self.pending, Some(p) if p.connection == conn) {
            self.pending = None;
            actions.cancel_pending_request = true;
            touched = true;
        }
        let belongs = matches!(&self.session, Some(s) if s.connection == conn);
        if belongs {
            let session = self.session.take().expect("membership checked above");
            session_id = Some(session.id.clone());
            self.release_remote_input(&session.id);
            actions = actions.union(CleanupActions::ALL);
            touched = true;
        }
        if touched {
            Some(self.issue_cleanup(session_id, actions))
        } else {
            None
        }
    }

    fn drop_state_for_device(&mut self, device_id: &str) -> Option<CleanupOrder> {
        let conns: Vec<ConnectionId> = self
            .connections
            .iter()
            .filter(|(_, record)| record.device_id == device_id)
            .map(|(id, _)| *id)
            .collect();
        for conn in &conns {
            if let Some(record) = self.connections.get_mut(conn) {
                record.alive = false;
            }
        }
        let mut actions = CleanupActions::NONE;
        let mut session_id = None;
        let mut touched = false;
        let pending_tied = self
            .pending
            .as_ref()
            .is_some_and(|p| conns.contains(&p.connection));
        if pending_tied {
            self.pending = None;
            actions.cancel_pending_request = true;
            touched = true;
        }
        let session_tied = self
            .session
            .as_ref()
            .is_some_and(|s| conns.contains(&s.connection));
        if session_tied {
            let session = self.session.take().expect("membership checked above");
            session_id = Some(session.id.clone());
            self.release_remote_input(&session.id);
            actions = actions.union(CleanupActions::ALL);
            touched = true;
        }
        if touched {
            Some(self.issue_cleanup(session_id, actions))
        } else {
            None
        }
    }

    fn issue_cleanup(
        &mut self,
        session_id: Option<String>,
        actions: CleanupActions,
    ) -> CleanupOrder {
        let (actions, session_id) = match self.pending_cleanup.take() {
            Some(previous) => (
                previous.actions.union(actions),
                session_id.or(previous.session_id),
            ),
            None => (actions, session_id),
        };
        let order = CleanupOrder {
            cleanup_id: self.ids.next_cleanup_id(),
            session_id,
            actions,
        };
        self.pending_cleanup = Some(order.clone());
        order
    }
}
