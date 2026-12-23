//! S19: local desktop remote-session endpoints.
//!
//! The service owns exactly one shared `RemoteSessions<UuidIds>` (created once
//! per service instance in `http::router`, cloned through `App`). Every
//! operation samples Instant and UTC milliseconds while holding the mutex, runs
//! the S16 transition and snapshots the result before releasing it; no guard is
//! ever held across an await. Phone connections (S407) are opened by the main
//! process only, through `/v1/internal/remote/connections`, after the paired
//! link proved the device; the phone never reaches these routes itself.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::{Json, extract::State, http::Uri};
use uuid::Uuid;

use crate::http::{App, Body, parse};
use crate::remote_session::{
    BatchApproval, BatchSummary, CleanupOrder, ClockSample, ConnectionId, ConnectionState,
    RemoteAsk, RemoteError, RemoteSessions, RemoteStateSnapshot, UuidIds,
};
use crate::{Error, Result};

#[derive(Clone)]
pub(crate) struct RemoteHub {
    inner: Arc<Mutex<Hub>>,
}

struct Hub {
    sessions: RemoteSessions<UuidIds>,
    start: Instant,
    #[cfg(test)]
    fake_clock: Option<ClockSample>,
}

pub(crate) enum BindingChange {
    Paired(String, u64),
    Revoked(String, u64),
}

/// Externally tagged newtype: exactly {"allow":bool}. Deserialize the original
/// bytes directly so duplicate fields are not collapsed by serde_json::Value.
#[derive(serde::Deserialize)]
pub(crate) enum DecisionBody {
    #[serde(rename = "allow")]
    Allow(bool),
}

impl Hub {
    fn now(&self) -> ClockSample {
        #[cfg(test)]
        if let Some(fake) = self.fake_clock {
            return fake;
        }
        let monotonic_ms = self.start.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0);
        ClockSample {
            monotonic_ms,
            unix_ms,
        }
    }
}

impl RemoteHub {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Hub {
                sessions: RemoteSessions::new(UuidIds),
                start: Instant::now(),
                #[cfg(test)]
                fake_clock: None,
            })),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Hub>> {
        self.inner.lock().map_err(|_| Error::Busy)
    }

    // Lock order: pairing -> remote. Only hold this guard for the synchronous
    // transaction and invalidation, so a decision cannot slip between them.
    pub(crate) fn update_binding<T>(
        &self,
        commit: impl FnOnce() -> Result<(T, BindingChange)>,
    ) -> Result<T> {
        let mut hub = self.lock()?;
        let (result, change) = commit()?;
        let now = hub.now().monotonic_ms;
        let outcome = match change {
            BindingChange::Paired(id, generation) => {
                hub.sessions.rebind_device(&id, generation, now)
            }
            BindingChange::Revoked(id, previous) => hub.sessions.revoke_device(&id, previous, now),
        };
        // No live connection, or the hub has already observed a newer binding.
        match outcome {
            Ok(_) | Err(RemoteError::NotFound | RemoteError::StaleGeneration) => Ok(result),
            Err(error) => Err(error.into()),
        }
    }

    fn open(&self, device: &str, name: &str, generation: u64) -> Result<String> {
        let id = self
            .lock()?
            .sessions
            .open_connection(device, name, generation)?;
        Ok(id.0.to_string())
    }

    fn connection(&self, id: ConnectionId) -> Result<ConnectionState> {
        let mut hub = self.lock()?;
        let now = hub.now().monotonic_ms;
        Ok(hub.sessions.connection_state(id, now)?)
    }

    fn ask(&self, id: ConnectionId, kind: RemoteAsk) -> Result<ConnectionState> {
        let mut hub = self.lock()?;
        let now = hub.now();
        hub.sessions.request(id, kind, now)?;
        Ok(hub.sessions.connection_state(id, now.monotonic_ms)?)
    }

    fn close(&self, id: ConnectionId) -> Result<()> {
        let mut hub = self.lock()?;
        let now = hub.now().monotonic_ms;
        match hub.sessions.disconnect(id, now) {
            Ok(_) | Err(RemoteError::UnknownConnection) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn give_back(&self, id: ConnectionId) -> Result<()> {
        let mut hub = self.lock()?;
        let now = hub.now().monotonic_ms;
        hub.sessions.give_back(id, now)?;
        Ok(())
    }

    fn input(&self, id: ConnectionId, batch: &InputBody) -> Result<&'static str> {
        let mut hub = self.lock()?;
        let now = hub.now().monotonic_ms;
        let summary = BatchSummary {
            session_id: &batch.session_id,
            seq: batch.seq,
            event_count: batch.count,
            valid: batch.valid,
        };
        Ok(match hub.sessions.approve_batch(id, &summary, now)? {
            BatchApproval::Approved { .. } => "approved",
            BatchApproval::Duplicate => "duplicate",
            BatchApproval::ControlRevoked { .. } => "revoked",
        })
    }

    fn acquire(&self, task: &str) -> Result<String> {
        let mut hub = self.lock()?;
        let now = hub.now().monotonic_ms;
        Ok(hub.sessions.acquire_ai(task, now)?.instance.to_string())
    }

    fn release(&self, task: &str, instance: Uuid) -> Result<()> {
        self.lock()?.sessions.release_ai(task, instance)?;
        Ok(())
    }

    fn pending(&self) -> Result<Option<CleanupOrder>> {
        Ok(self.lock()?.sessions.pending_cleanup().cloned())
    }

    fn finish(&self, id: &str) -> Result<()> {
        self.lock()?.sessions.finish_cleanup(id)?;
        Ok(())
    }

    /// Read-only snapshot; also drops an expired pending card before answering.
    pub(crate) fn snapshot(&self) -> Result<RemoteStateSnapshot> {
        let mut hub = self.lock()?;
        let now = hub.now();
        Ok(hub.sessions.snapshot(now.monotonic_ms))
    }

    /// Accept or deny the one pending card, then return the new snapshot.
    pub(crate) fn decide(&self, request_id: &str, allow: bool) -> Result<RemoteStateSnapshot> {
        let mut hub = self.lock()?;
        let now = hub.now();
        hub.sessions.decide(request_id, allow, now)?;
        Ok(hub.sessions.snapshot(now.monotonic_ms))
    }

    /// Take control back (viewing stays); returns the new snapshot.
    pub(crate) fn take_back(&self, session_id: &str) -> Result<RemoteStateSnapshot> {
        let mut hub = self.lock()?;
        let now = hub.now();
        let _ = hub.sessions.take_back(session_id, now.monotonic_ms)?;
        Ok(hub.sessions.snapshot(now.monotonic_ms))
    }

    /// Stop the whole session (viewing and control); returns the new snapshot.
    pub(crate) fn stop(&self, session_id: &str) -> Result<RemoteStateSnapshot> {
        let mut hub = self.lock()?;
        let now = hub.now();
        let _ = hub.sessions.stop(session_id, now.monotonic_ms)?;
        Ok(hub.sessions.snapshot(now.monotonic_ms))
    }
}

impl From<RemoteError> for Error {
    fn from(error: RemoteError) -> Self {
        match error {
            RemoteError::InvalidInput => Error::Invalid,
            RemoteError::Busy => Error::Busy,
            RemoteError::NotFound
            | RemoteError::UnknownConnection
            | RemoteError::ConnectionClosed
            | RemoteError::StaleGeneration
            | RemoteError::DeviceRevoked
            | RemoteError::StaleSession => Error::Missing,
            RemoteError::Expired
            | RemoteError::AttemptUsed
            | RemoteError::CleanupPending
            | RemoteError::NotViewing
            | RemoteError::NotControlling
            | RemoteError::UnknownCleanup
            | RemoteError::NotHolder => Error::Revision,
        }
    }
}

/// Only canonical lowercase hyphenated UUIDs are accepted in paths.
fn canonical_uuid(raw: &str) -> Result<String> {
    let parsed = Uuid::parse_str(raw).map_err(|_| Error::Invalid)?;
    let canonical = parsed.hyphenated().to_string();
    if canonical == raw {
        Ok(canonical)
    } else {
        Err(Error::Invalid)
    }
}

// All three writes end with /{id}/{action}. Check the literal segment before
// Path extraction can percent-decode noncanonical spellings.
fn target_id(uri: &Uri) -> Result<String> {
    canonical_uuid(uri.path().rsplit('/').nth(1).ok_or(Error::Invalid)?)
}

fn require_empty_object(value: &serde_json::Value) -> Result<()> {
    match value.as_object() {
        Some(object) if object.is_empty() => Ok(()),
        _ => Err(Error::Invalid),
    }
}

// Main process only. Neither lease tokens nor cleanup IDs are part of RemoteState.
pub(crate) async fn cleanup(State(app): State<App>) -> Result<Json<Option<CleanupOrder>>> {
    app.remote.pending().map(Json)
}

pub(crate) async fn finish(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<()>> {
    require_empty_object(&parse(body)?)?;
    app.remote.finish(&target_id(&uri)?)?;
    Ok(Json(()))
}

pub(crate) async fn acquire(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<String>> {
    require_empty_object(&parse(body)?)?;
    app.remote.acquire(&target_id(&uri)?).map(Json)
}

#[derive(serde::Deserialize)]
pub(crate) enum ReleaseBody {
    #[serde(rename = "instance")]
    Instance(String),
}

pub(crate) async fn release(
    State(app): State<App>,
    uri: Uri,
    body: Body<ReleaseBody>,
) -> Result<Json<()>> {
    let ReleaseBody::Instance(value) = parse(body)?;
    let instance = Uuid::parse_str(&value).map_err(|_| Error::Invalid)?;
    if instance.to_string() != value {
        return Err(Error::Invalid);
    }
    app.remote.release(&target_id(&uri)?, instance)?;
    Ok(Json(()))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OpenBody {
    device_id: String,
    generation: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AskBody {
    control: bool,
}

/// Summary only: pointer events are parsed and executed by the main process.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputBody {
    session_id: String,
    seq: u64,
    count: usize,
    valid: bool,
}

fn connection_id(uri: &Uri) -> Result<ConnectionId> {
    Uuid::parse_str(&target_id(uri)?)
        .map(ConnectionId)
        .map_err(|_| Error::Invalid)
}

/// POST /v1/internal/remote/connections. The pairing is read and the connection opened under
/// the pairing lock, so a revocation cannot slip in between (lock order: pairing -> remote).
pub(crate) async fn open(
    State(app): State<App>,
    body: Body<OpenBody>,
) -> Result<Json<String>> {
    let req = parse(body)?;
    let pairing = app.pairing;
    let remote = app.remote;
    app.db
        .call(move |conn| {
            let (id, generation) = (&req.device_id, req.generation);
            crate::pairing::with_active_device(&pairing, conn, id, generation, |name| {
                remote.open(id, name, generation).map(Json)
            })
        })
        .await
}

/// GET /v1/internal/remote/connections/{id}/state
pub(crate) async fn connection(
    State(app): State<App>,
    uri: Uri,
) -> Result<Json<ConnectionState>> {
    app.remote.connection(connection_id(&uri)?).map(Json)
}

pub(crate) async fn ask(
    State(app): State<App>,
    uri: Uri,
    body: Body<AskBody>,
) -> Result<Json<ConnectionState>> {
    let kind = if parse(body)?.control {
        RemoteAsk::Control
    } else {
        RemoteAsk::View
    };
    app.remote.ask(connection_id(&uri)?, kind).map(Json)
}

pub(crate) async fn close(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<()>> {
    require_empty_object(&parse(body)?)?;
    app.remote.close(connection_id(&uri)?).map(Json)
}

pub(crate) async fn give_back(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<()>> {
    require_empty_object(&parse(body)?)?;
    app.remote.give_back(connection_id(&uri)?).map(Json)
}

pub(crate) async fn input(
    State(app): State<App>,
    uri: Uri,
    body: Body<InputBody>,
) -> Result<Json<&'static str>> {
    let batch = parse(body)?;
    app.remote.input(connection_id(&uri)?, &batch).map(Json)
}

/// GET /v1/remote
pub(crate) async fn state(State(app): State<App>) -> Result<Json<RemoteStateSnapshot>> {
    app.remote.snapshot().map(Json)
}

/// POST /v1/remote/requests/{id}/decision  body: {"allow": bool}
pub(crate) async fn decide(
    State(app): State<App>,
    uri: Uri,
    body: Body<DecisionBody>,
) -> Result<Json<RemoteStateSnapshot>> {
    let DecisionBody::Allow(allow) = parse(body)?;
    let id = target_id(&uri)?;
    app.remote.decide(&id, allow).map(Json)
}

/// POST /v1/remote/sessions/{id}/take-back  body: {}
pub(crate) async fn take_back(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<RemoteStateSnapshot>> {
    let value = parse(body)?;
    require_empty_object(&value)?;
    let id = target_id(&uri)?;
    app.remote.take_back(&id).map(Json)
}

/// POST /v1/remote/sessions/{id}/stop  body: {}
pub(crate) async fn stop(
    State(app): State<App>,
    uri: Uri,
    body: Body<serde_json::Value>,
) -> Result<Json<RemoteStateSnapshot>> {
    let value = parse(body)?;
    require_empty_object(&value)?;
    let id = target_id(&uri)?;
    app.remote.stop(&id).map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_session::{CleanupActions, ConnectionId};
    use serde_json::json;

    impl RemoteHub {
        fn test_new() -> Self {
            let hub = Self::new();
            hub.set_clock(1_000, 1_700_000_000_000);
            hub
        }

        fn set_clock(&self, monotonic_ms: u64, unix_ms: u64) {
            self.inner.lock().unwrap().fake_clock = Some(ClockSample {
                monotonic_ms,
                unix_ms,
            });
        }

        fn advance(&self, delta_ms: u64) {
            let mut hub = self.inner.lock().unwrap();
            let now = hub.now();
            hub.fake_clock = Some(ClockSample {
                monotonic_ms: now.monotonic_ms + delta_ms,
                unix_ms: now.unix_ms + delta_ms,
            });
        }

        fn with_sessions<R>(
            &self,
            f: impl FnOnce(&mut RemoteSessions<UuidIds>, ClockSample) -> R,
        ) -> R {
            let mut hub = self.inner.lock().unwrap();
            let now = hub.now();
            f(&mut hub.sessions, now)
        }
    }

    /// Inject a fake phone connection (production has no transport wiring yet).
    fn fake_phone(hub: &RemoteHub, device_id: &str, name: &str) -> ConnectionId {
        hub.with_sessions(|sessions, _now| sessions.open_connection(device_id, name, 1).unwrap())
    }

    fn pending_view(hub: &RemoteHub, conn: ConnectionId) -> String {
        hub.with_sessions(|sessions, now| {
            sessions
                .apply_view(conn, ClockSample::from(now))
                .unwrap()
                .id
        })
    }

    fn pending_control(hub: &RemoteHub, conn: ConnectionId) -> String {
        hub.with_sessions(|sessions, now| {
            sessions
                .apply_control(conn, ClockSample::from(now))
                .unwrap()
                .id
        })
    }

    /// Inject a fake phone that has been granted viewing and then control.
    fn controlling_session(hub: &RemoteHub) -> (ConnectionId, String) {
        let conn = fake_phone(hub, "device-1", "示例手机");
        let view = pending_view(hub, conn);
        let granted = hub.decide(&view, true).unwrap();
        let session_id = granted.session.unwrap().id;
        let control = pending_control(hub, conn);
        let controlling = hub.decide(&control, true).unwrap();
        assert!(controlling.session.as_ref().unwrap().control);
        assert_eq!(controlling.session.as_ref().unwrap().id, session_id);
        (conn, session_id)
    }

    #[test]
    fn committed_revocation_stops_only_its_own_session_and_keeps_cleanup_private() {
        let hub = RemoteHub::test_new();
        let (_, session) = controlling_session(&hub);
        assert!(matches!(hub.acquire("ai"), Err(Error::Busy)));
        assert!(hub.update_binding::<()>(|| Err(Error::Revision)).is_err());
        hub.update_binding(|| Ok(((), BindingChange::Revoked("other".into(), 1))))
            .unwrap();
        assert!(hub.snapshot().unwrap().session.unwrap().control);
        hub.take_back(&session).unwrap();
        let previous = hub.pending().unwrap().unwrap();
        hub.update_binding(|| Ok(((), BindingChange::Revoked("device-1".into(), 1))))
            .unwrap();
        let order = hub.pending().unwrap().unwrap();
        assert_eq!(order.session_id.as_deref(), Some(session.as_str()));
        assert_eq!(order.actions, CleanupActions::ALL);
        assert_eq!(
            serde_json::to_value(hub.snapshot().unwrap()).unwrap(),
            json!({"requests":[],"session":null})
        );
        assert!(hub.finish(&previous.cleanup_id).is_err());
        assert!(matches!(hub.acquire("ai"), Err(Error::Revision)));
        hub.finish(&order.cleanup_id).unwrap();
        hub.finish(&order.cleanup_id).unwrap();
        assert!(hub.pending().unwrap().is_none());
        let token = hub.acquire("ai").unwrap().parse().unwrap();
        assert!(hub.release("other", token).is_err());
        assert!(hub.acquire("other").is_err());
        hub.release("ai", token).unwrap();
        hub.acquire("ai").unwrap();
        assert!(hub.release("ai", token).is_err());
    }

    #[test]
    fn a_phone_connection_only_sees_and_drives_itself() {
        let hub = RemoteHub::test_new();
        let id = |raw: String| ConnectionId(raw.parse().unwrap());
        let one = id(hub.open("phone-1", "one", 1).unwrap());
        let two = id(hub.open("phone-2", "two", 1).unwrap());
        assert_eq!(
            hub.ask(one, RemoteAsk::View).unwrap().asking,
            Some(RemoteAsk::View)
        );
        assert!(matches!(hub.ask(two, RemoteAsk::View), Err(Error::Busy)));
        let other = hub.connection(two).unwrap();
        assert!(other.asking.is_none() && !other.used_view && other.session_id.is_none());

        let card = hub.snapshot().unwrap().requests[0].id.clone();
        hub.decide(&card, true).unwrap();
        let session = hub.connection(one).unwrap().session_id.unwrap();
        assert!(hub.connection(two).unwrap().session_id.is_none());
        let batch = |seq| InputBody {
            session_id: session.clone(),
            seq,
            count: 1,
            valid: true,
        };
        assert!(hub.input(one, &batch(1)).is_err(), "viewing is not control");

        hub.ask(one, RemoteAsk::Control).unwrap();
        let card = hub.snapshot().unwrap().requests[0].id.clone();
        hub.decide(&card, true).unwrap();
        assert!(hub.connection(one).unwrap().control);
        assert!(hub.input(two, &batch(1)).is_err());
        assert_eq!(hub.input(one, &batch(1)).unwrap(), "approved");
        assert_eq!(hub.input(one, &batch(1)).unwrap(), "duplicate");
        assert!(hub.give_back(two).is_err());
        hub.give_back(one).unwrap();
        let state = hub.connection(one).unwrap();
        assert!(!state.control && state.used_control && state.session_id.is_some());
        assert!(hub.input(one, &batch(2)).is_err());

        hub.close(two).unwrap();
        assert!(hub.connection(one).unwrap().session_id.is_some());
        hub.close(one).unwrap();
        hub.close(one).unwrap();
        assert!(hub.connection(one).is_err());
        assert!(hub.snapshot().unwrap().session.is_none());
        assert!(hub.pending().unwrap().unwrap().actions.stop_view);
    }

    #[test]
    fn rebind_drops_pending_and_old_connections() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "phone", "phone");
        let card = pending_view(&hub, conn);
        hub.update_binding(|| Ok(((), BindingChange::Paired("phone".into(), 2))))
            .unwrap();
        assert!(hub.decide(&card, true).is_err());
        assert!(
            hub.pending()
                .unwrap()
                .unwrap()
                .actions
                .cancel_pending_request
        );
        hub.with_sessions(|s, _| {
            assert!(s.open_connection("phone", "phone", 1).is_err());
            assert!(s.open_connection("phone", "phone", 2).is_ok());
        });
    }

    #[test]
    fn empty_state_serializes_only_requests_and_session() {
        let hub = RemoteHub::test_new();
        let value = serde_json::to_value(hub.snapshot().unwrap()).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["requests", "session"]);
        assert_eq!(value["requests"], json!([]));
        assert!(value["session"].is_null());
    }

    #[test]
    fn clones_share_one_state_machine_and_lock() {
        let hub = RemoteHub::test_new();
        let clone = hub.clone();
        let conn = fake_phone(&clone, "device-1", "示例手机");
        let request_id = pending_view(&clone, conn);
        assert_eq!(hub.snapshot().unwrap().requests.len(), 1);
        let session_id = clone.decide(&request_id, true).unwrap().session.unwrap().id;
        assert_eq!(hub.snapshot().unwrap().session.unwrap().id, session_id);
        let stopped = hub.stop(&session_id).unwrap();
        assert!(stopped.session.is_none());
        assert!(clone.snapshot().unwrap().session.is_none());
    }

    #[test]
    fn another_service_instance_cannot_see_or_decide_a_pending_request() {
        let first = RemoteHub::test_new();
        let other = RemoteHub::test_new();
        let id = pending_view(&first, fake_phone(&first, "device-1", "test"));
        assert!(other.snapshot().unwrap().requests.is_empty());
        assert!(matches!(other.decide(&id, true), Err(Error::Missing)));
        assert_eq!(first.snapshot().unwrap().requests[0].id, id);
    }

    #[test]
    fn concurrent_opposite_decisions_produce_one_winner_and_one_snapshot() {
        let hub = RemoteHub::test_new();
        let id = pending_view(&hub, fake_phone(&hub, "device-1", "test"));
        let start = std::sync::Barrier::new(2);
        let (allow, deny) = std::thread::scope(|scope| {
            let approving = scope.spawn(|| {
                start.wait();
                hub.decide(&id, true)
            });
            start.wait();
            let deny = hub.decide(&id, false);
            (approving.join().unwrap(), deny)
        });
        let state = hub.snapshot().unwrap();
        assert!(state.requests.is_empty());
        match (allow, deny) {
            (Ok(snapshot), Err(Error::Missing)) => {
                assert_eq!(snapshot, state);
                assert!(!state.session.unwrap().control);
            }
            (Err(Error::Missing), Ok(snapshot)) => {
                assert_eq!(snapshot, state);
                assert!(state.session.is_none());
            }
            _ => panic!("only one decision may consume a card"),
        }
    }

    #[test]
    fn approved_view_decision_returns_a_session_snapshot() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");
        let request_id = pending_view(&hub, conn);
        let before = hub.snapshot().unwrap();
        assert_eq!(before.requests.len(), 1);
        assert_eq!(before.requests[0].id, request_id);
        assert_eq!(before.requests[0].device_name, "示例手机");
        assert_eq!(before.requests[0].expires_at, 1_700_000_000_000 + 30_000);

        let after = serde_json::to_value(hub.decide(&request_id, true).unwrap()).unwrap();
        assert_eq!(after["requests"], json!([]));
        let session = &after["session"];
        assert_eq!(session["deviceId"], "device-1");
        assert_eq!(session["deviceName"], "示例手机");
        assert_eq!(session["startedAt"], 1_700_000_000_000_i64);
        assert_eq!(session["control"], false);
        assert!(session["id"].as_str().is_some());
    }

    #[test]
    fn denied_expired_and_duplicate_decisions_never_grant_permission() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");

        // Deny: no session, card gone, a second decision finds nothing (404).
        let denied = pending_view(&hub, conn);
        let snap = hub.decide(&denied, false).unwrap();
        assert!(snap.session.is_none());
        assert!(snap.requests.is_empty());
        assert!(matches!(hub.decide(&denied, true), Err(Error::Missing)));

        // Duplicate decision after approval also finds nothing.
        let conn2 = fake_phone(&hub, "device-2", "第二台手机");
        let first = pending_view(&hub, conn2);
        let granted = hub.decide(&first, true).unwrap();
        let session_id = granted.session.unwrap().id;
        assert!(matches!(hub.decide(&first, true), Err(Error::Missing)));
        assert!(matches!(hub.decide(&first, false), Err(Error::Missing)));
        // The granted session stays untouched.
        assert_eq!(hub.snapshot().unwrap().session.unwrap().id, session_id);
    }

    #[test]
    fn expired_card_is_dropped_and_returns_conflict() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");
        let request_id = pending_view(&hub, conn);
        hub.advance(29_999);
        assert_eq!(hub.snapshot().unwrap().requests.len(), 1);
        hub.advance(1);
        // now >= deadline: deciding the expired card is a conflict and grants nothing.
        assert!(matches!(
            hub.decide(&request_id, true),
            Err(Error::Revision)
        ));
        assert!(matches!(hub.decide(&request_id, true), Err(Error::Missing)));
        assert!(hub.snapshot().unwrap().session.is_none());

        // A snapshot read at the deadline drops an expired card too.
        let conn2 = fake_phone(&hub, "device-2", "第二台手机");
        let card2 = pending_view(&hub, conn2);
        hub.advance(30_000);
        assert!(hub.snapshot().unwrap().requests.is_empty());
        assert!(matches!(hub.decide(&card2, true), Err(Error::Missing)));
        assert!(hub.snapshot().unwrap().session.is_none());
    }

    #[test]
    fn take_back_removes_control_but_keeps_viewing() {
        let hub = RemoteHub::test_new();
        let (_conn, session_id) = controlling_session(&hub);
        let snap = hub.take_back(&session_id).unwrap();
        assert!(snap.requests.is_empty());
        let session = snap.session.expect("viewing session must remain");
        assert_eq!(session.id, session_id);
        assert!(!session.control);
        assert_eq!(session.device_id, "device-1");
        // Taking back again is a harmless no-op that keeps the picture.
        let again = hub.take_back(&session_id).unwrap();
        assert!(!again.session.unwrap().control);
        // Unknown session id is 404.
        assert!(matches!(
            hub.take_back("00000000-0000-4000-8000-000000000000"),
            Err(Error::Missing)
        ));
    }

    #[test]
    fn pending_control_card_is_cancelled_by_take_back() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");
        let view = pending_view(&hub, conn);
        let session_id = hub.decide(&view, true).unwrap().session.unwrap().id;
        let control = pending_control(&hub, conn);
        assert_eq!(hub.snapshot().unwrap().requests.len(), 1);

        let snap = hub.take_back(&session_id).unwrap();
        assert!(snap.requests.is_empty());
        assert!(!snap.session.unwrap().control);
        // Late approval of the cancelled card is 404 (card no longer exists).
        assert!(matches!(hub.decide(&control, true), Err(Error::Missing)));
    }

    #[test]
    fn stop_clears_requests_viewing_and_control() {
        let hub = RemoteHub::test_new();
        let (_conn, session_id) = controlling_session(&hub);
        let snap = hub.stop(&session_id).unwrap();
        assert!(snap.requests.is_empty());
        assert!(snap.session.is_none());
        let value = serde_json::to_value(snap).unwrap();
        assert_eq!(value, json!({ "requests": [], "session": null }));

        let cleanup = hub
            .with_sessions(|sessions, _| sessions.pending_cleanup().cloned())
            .expect("stop emits cleanup instructions");
        assert_eq!(cleanup.session_id.as_deref(), Some(session_id.as_str()));
        assert_eq!(cleanup.actions, CleanupActions::ALL);

        // The old session id no longer exists.
        assert!(matches!(hub.stop(&session_id), Err(Error::Missing)));
        assert!(matches!(hub.take_back(&session_id), Err(Error::Missing)));
    }

    #[test]
    fn stop_cancels_a_pending_control_card() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");
        let view = pending_view(&hub, conn);
        let session_id = hub.decide(&view, true).unwrap().session.unwrap().id;
        let control = pending_control(&hub, conn);
        assert_eq!(hub.snapshot().unwrap().requests.len(), 1);

        let snap = hub.stop(&session_id).unwrap();
        assert!(snap.requests.is_empty());
        assert!(snap.session.is_none());
        assert!(matches!(hub.decide(&control, true), Err(Error::Missing)));
    }

    #[test]
    fn unconfirmed_cleanup_blocks_a_new_phone_from_viewing() {
        let hub = RemoteHub::test_new();
        let (_old_conn, session_id) = controlling_session(&hub);
        hub.take_back(&session_id).unwrap();
        hub.stop(&session_id).unwrap();
        let cleanup = hub
            .with_sessions(|sessions, _| sessions.pending_cleanup().cloned())
            .expect("cleanup still pending until confirmed");
        assert!(cleanup.actions.stop_view);

        // A new phone cannot open a viewing request while cleanup is unconfirmed.
        let new_conn = fake_phone(&hub, "device-2", "第二台手机");
        let blocked = hub.with_sessions(|sessions, now| {
            sessions
                .apply_view(new_conn, ClockSample::from(now))
                .unwrap_err()
        });
        assert_eq!(blocked, RemoteError::CleanupPending);
        assert!(hub.snapshot().unwrap().requests.is_empty());
        assert!(hub.snapshot().unwrap().session.is_none());

        // Once the main process confirms cleanup, the new phone can ask again.
        let cleanup_id = cleanup.cleanup_id.clone();
        let confirmed = hub.with_sessions(|sessions, _| sessions.finish_cleanup(&cleanup_id));
        assert!(confirmed.is_ok());
        let request = pending_view(&hub, new_conn);
        let granted = hub.decide(&request, true).unwrap();
        let session = granted.session.expect("new phone can view after cleanup");
        assert_eq!(session.device_id, "device-2");
    }

    #[test]
    fn ai_control_blocks_remote_control_without_blocking_viewing() {
        let hub = RemoteHub::test_new();
        let conn = fake_phone(&hub, "device-1", "示例手机");
        let view = pending_view(&hub, conn);
        let session_id = hub.decide(&view, true).unwrap().session.unwrap().id;
        hub.with_sessions(|sessions, now| sessions.acquire_ai("task-1", now.unix_ms))
            .unwrap();
        assert_eq!(
            hub.with_sessions(|sessions, now| sessions
                .apply_control(conn, ClockSample::from(now))
                .unwrap_err()),
            RemoteError::Busy
        );
        // Viewing stays; stopping still works.
        assert_eq!(hub.snapshot().unwrap().session.unwrap().id, session_id);
        assert!(hub.stop(&session_id).is_ok());
    }

    #[test]
    fn only_canonical_lowercase_hyphenated_uuids_are_accepted() {
        let valid = "550e8400-e29b-41d4-a716-446655440000";
        assert_eq!(canonical_uuid(valid).unwrap(), valid);
        for bad in [
            "550E8400-E29B-41D4-A716-446655440000",
            "550e8400e29b41d4a716446655440000",
            "{550e8400-e29b-41d4-a716-446655440000}",
            "550e8400-e29b-41d4-a716-44665544000",
            "not-a-uuid",
            "",
        ] {
            assert!(matches!(canonical_uuid(bad), Err(Error::Invalid)), "{bad}");
        }
    }

    #[test]
    fn write_bodies_are_strict_objects() {
        for allow in [true, false] {
            let DecisionBody::Allow(result) =
                serde_json::from_value(json!({ "allow": allow })).unwrap();
            assert_eq!(result, allow);
        }
        for bad in [
            json!({}),
            json!({ "allow": "true" }),
            json!({ "allow": 1 }),
            json!({ "allow": null }),
            json!({ "allow": true, "extra": 1 }),
            json!([true]),
            json!(null),
            json!("true"),
        ] {
            assert!(
                serde_json::from_value::<DecisionBody>(bad.clone()).is_err(),
                "{bad}"
            );
        }
        assert!(require_empty_object(&json!({})).is_ok());
        assert!(matches!(
            require_empty_object(&json!({ "extra": 1 })),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            require_empty_object(&json!([])),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            require_empty_object(&json!(null)),
            Err(Error::Invalid)
        ));
    }
}
