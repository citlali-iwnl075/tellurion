//! S16 offline tests for the remote-session authorization state machine.
//!
//! Everything here is local and deterministic: fake clock (millisecond integers), fake
//! connection ids allocated by the machine itself, an injected id source with shared
//! counters, and a counting fake executor for cleanup orders / approved batches. No
//! sockets, network, real device, window, keyboard/mouse, model or profile data.

#[allow(dead_code)]
#[path = "../src/remote_session.rs"]
mod remote_session;

use remote_session::*;
use std::cell::RefCell;
use std::rc::Rc;

const T0: u64 = 1_000_000;

// Most tests advance both fake clocks together.
impl From<u64> for ClockSample {
    fn from(ms: u64) -> Self {
        Self {
            monotonic_ms: ms,
            unix_ms: ms,
        }
    }
}

#[test]
fn expiry_uses_elapsed_time_even_when_wall_clock_moves() {
    let mut m = machine();
    let c = open(&mut m, "device-a", 1);
    let r = m
        .apply_view(
            c,
            ClockSample {
                monotonic_ms: 10,
                unix_ms: T0,
            },
        )
        .unwrap();
    assert_eq!(r.expires_at, T0 + REQUEST_TTL_MS);
    assert!(matches!(
        m.decide(
            &r.id,
            true,
            ClockSample {
                monotonic_ms: 11,
                unix_ms: T0 * 2
            }
        ),
        Ok(Decision::ViewGranted(_))
    ));
    let r = m
        .apply_control(
            c,
            ClockSample {
                monotonic_ms: 12,
                unix_ms: T0 * 2,
            },
        )
        .unwrap();
    assert_eq!(
        m.decide(
            &r.id,
            true,
            ClockSample {
                monotonic_ms: 12 + REQUEST_TTL_MS,
                unix_ms: T0
            }
        ),
        Err(RemoteError::Expired)
    );
    assert!(!m.snapshot(12 + REQUEST_TTL_MS).session.unwrap().control);
}

#[test]
fn delayed_release_cannot_free_a_restarted_ai_task() {
    let mut m = machine();
    let a = m.acquire_ai("same", T0).unwrap();
    m.release_ai("same", a.instance).unwrap();
    let b = m.acquire_ai("same", T0 + 1).unwrap();
    assert_eq!(
        m.release_ai("same", a.instance),
        Err(RemoteError::NotHolder)
    );
    assert_eq!(m.acquire_ai("other", T0 + 2), Err(RemoteError::Busy));
    m.release_ai("same", b.instance).unwrap();
}

#[test]
fn old_revocation_after_rebinding_cannot_end_the_new_session() {
    let mut m = machine();
    open(&mut m, "device-a", 1);
    m.rebind_device("device-a", 3, T0).unwrap();
    let c = open(&mut m, "device-a", 3);
    let session = grant_view(&mut m, c, T0 + 1);
    assert_eq!(
        m.revoke_device("device-a", 1, T0 + 2),
        Err(RemoteError::StaleGeneration)
    );
    assert_eq!(m.snapshot(T0 + 2).session, Some(session));
}

#[derive(Default)]
struct Counters {
    request: u64,
    session: u64,
    cleanup: u64,
}

/// Injective id source with independent request/session/cleanup counters. Clones share the
/// same counters, so a second machine using a clone never reuses an old id.
#[derive(Clone)]
struct SharedIds(Rc<RefCell<Counters>>);

impl SharedIds {
    fn new() -> Self {
        Self(Rc::new(RefCell::new(Counters::default())))
    }
}

impl IdSource for SharedIds {
    fn next_request_id(&mut self) -> String {
        let mut counters = self.0.borrow_mut();
        counters.request += 1;
        format!("request-{}", counters.request)
    }

    fn next_session_id(&mut self) -> String {
        let mut counters = self.0.borrow_mut();
        counters.session += 1;
        format!("session-{}", counters.session)
    }

    fn next_cleanup_id(&mut self) -> String {
        let mut counters = self.0.borrow_mut();
        counters.cleanup += 1;
        format!("cleanup-{}", counters.cleanup)
    }
}

fn machine() -> RemoteSessions<SharedIds> {
    RemoteSessions::new(SharedIds::new())
}

#[test]
fn late_disconnect_after_restart_cannot_close_the_new_view() {
    let ids = SharedIds::new();
    let mut old = RemoteSessions::new(ids.clone());
    let conn = open(&mut old, "device-a", 1);
    let mut new = RemoteSessions::new(ids);
    let (_, session) = controlling(&mut new, T0);
    assert_eq!(
        new.disconnect(conn, T0 + 1),
        Err(RemoteError::UnknownConnection)
    );
    assert_eq!(new.snapshot(T0 + 1).session, Some(session));
}

#[test]
fn old_view_must_finish_stopping_before_another_device_can_watch() {
    let mut m = machine();
    let (_, session) = controlling(&mut m, T0);
    let order = m.stop(&session.id, T0 + 1).unwrap();
    let next = open(&mut m, "device-b", 1);
    assert_eq!(m.apply_view(next, T0 + 2), Err(RemoteError::CleanupPending));
    assert_eq!(m.pending_cleanup(), Some(&order));
    m.finish_cleanup(&order.cleanup_id).unwrap();
    assert!(!grant_view(&mut m, next, T0 + 3).control);
}

#[test]
fn stale_duplicate_cannot_revoke_current_control() {
    let mut m = machine();
    let (c, session) = controlling(&mut m, T0);
    m.approve_batch(c, &batch(&session.id, 1, 1), T0 + 1)
        .unwrap();
    assert_eq!(
        m.approve_batch(c, &batch(&session.id, 1, 0), T0 + 2),
        Ok(BatchApproval::Duplicate)
    );
    assert_eq!(m.snapshot(T0 + 2).session, Some(session));
}

/// Counting fake host executor. Rejections must leave every counter at zero.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct FakeExecutor {
    cancel_pending: usize,
    clear_input_queue: usize,
    release_pointer: usize,
    stop_view: usize,
    batches: usize,
    events: usize,
}

impl FakeExecutor {
    fn execute(&mut self, order: &CleanupOrder) {
        if order.actions.cancel_pending_request {
            self.cancel_pending += 1;
        }
        if order.actions.clear_input_queue {
            self.clear_input_queue += 1;
        }
        if order.actions.release_pointer {
            self.release_pointer += 1;
        }
        if order.actions.stop_view {
            self.stop_view += 1;
        }
    }

    fn execute_batch(
        &mut self,
        machine: &RemoteSessions<SharedIds>,
        conn: ConnectionId,
        session_id: &str,
        approval: BatchApproval,
    ) {
        if !machine.control_live(conn, session_id) {
            return;
        }
        if let BatchApproval::Approved { event_count, .. } = approval {
            self.batches += 1;
            self.events += event_count;
        }
    }

    fn total(&self) -> usize {
        self.cancel_pending
            + self.clear_input_queue
            + self.release_pointer
            + self.stop_view
            + self.batches
    }

    fn nothing_done(&self) -> bool {
        self.total() == 0
    }
}

fn empty_state() -> RemoteStateSnapshot {
    RemoteStateSnapshot {
        requests: Vec::new(),
        session: None,
    }
}

fn open_as(
    machine: &mut RemoteSessions<SharedIds>,
    device_id: &str,
    device_name: &str,
    generation: u64,
) -> ConnectionId {
    machine
        .open_connection(device_id, device_name, generation)
        .unwrap()
}

fn open(machine: &mut RemoteSessions<SharedIds>, device_id: &str, generation: u64) -> ConnectionId {
    let device_name = format!("{device_id}-phone");
    open_as(machine, device_id, &device_name, generation)
}

fn grant_view(
    machine: &mut RemoteSessions<SharedIds>,
    conn: ConnectionId,
    now: u64,
) -> RemoteSessionSnapshot {
    let request = machine.apply_view(conn, now).unwrap();
    match machine.decide(&request.id, true, now).unwrap() {
        Decision::ViewGranted(session) => session,
        other => panic!("expected ViewGranted, got {other:?}"),
    }
}

fn grant_control(
    machine: &mut RemoteSessions<SharedIds>,
    conn: ConnectionId,
    now: u64,
) -> RemoteSessionSnapshot {
    let request = machine.apply_control(conn, now).unwrap();
    assert_eq!(request.kind, RemoteAsk::Control);
    match machine.decide(&request.id, true, now).unwrap() {
        Decision::ControlGranted(session) => session,
        other => panic!("expected ControlGranted, got {other:?}"),
    }
}

/// Open a fresh device-a connection, grant view and grant control at `now`.
fn controlling(
    machine: &mut RemoteSessions<SharedIds>,
    now: u64,
) -> (ConnectionId, RemoteSessionSnapshot) {
    let conn = open(machine, "device-a", 1);
    let view = grant_view(machine, conn, now);
    let session = grant_control(machine, conn, now);
    assert_eq!(session.id, view.id);
    assert!(session.control);
    (conn, session)
}

fn batch<'a>(session_id: &'a str, seq: u64, event_count: usize) -> BatchSummary<'a> {
    BatchSummary {
        session_id,
        seq,
        event_count,
        valid: true,
    }
}

fn take_back_control(_actions: CleanupActions) -> CleanupActions {
    CleanupActions {
        cancel_pending_request: false,
        clear_input_queue: true,
        release_pointer: true,
        stop_view: false,
    }
}

// ---------------------------------------------------------------------------
// Snapshot JSON (camelCase per protocol/remote-session.md)
// ---------------------------------------------------------------------------

#[test]
fn snapshot_initial_json_is_empty_and_camel_case() {
    let mut machine = machine();
    let snapshot = machine.snapshot(T0);
    assert_eq!(snapshot, empty_state());
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        r#"{"requests":[],"session":null}"#
    );
    let decoded: RemoteStateSnapshot =
        serde_json::from_str(r#"{"requests":[],"session":null}"#).unwrap();
    assert_eq!(decoded, snapshot);
}

#[test]
fn snapshot_pending_request_json_uses_camel_case_fields() {
    let mut machine = machine();
    let conn = open_as(&mut machine, "device-a", "phone-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    assert_eq!(request.id, "request-1");
    assert_eq!(request.kind, RemoteAsk::View);
    assert_eq!(request.device_id, "device-a");
    assert_eq!(request.device_name, "phone-a");
    assert_eq!(request.expires_at, T0 + REQUEST_TTL_MS);
    let snapshot = machine.snapshot(T0);
    let expected = format!(
        r#"{{"requests":[{{"id":"request-1","deviceId":"device-a","deviceName":"phone-a","kind":"view","expiresAt":{}}}],"session":null}}"#,
        T0 + REQUEST_TTL_MS
    );
    assert_eq!(serde_json::to_string(&snapshot).unwrap(), expected);
    let decoded: RemoteStateSnapshot = serde_json::from_str(&expected).unwrap();
    assert_eq!(decoded, snapshot);
}

#[test]
fn snapshot_session_json_uses_camel_case_fields_for_view_and_control() {
    let mut machine = machine();
    let conn = open_as(&mut machine, "device-a", "phone-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    assert_eq!(view.id, "session-1");
    assert_eq!(view.started_at, T0);
    assert!(!view.control);

    let snapshot = machine.snapshot(T0);
    let expected_view = format!(
        r#"{{"requests":[],"session":{{"id":"session-1","deviceId":"device-a","deviceName":"phone-a","startedAt":{},"control":false}}}}"#,
        T0
    );
    assert_eq!(serde_json::to_string(&snapshot).unwrap(), expected_view);
    let decoded: RemoteStateSnapshot = serde_json::from_str(&expected_view).unwrap();
    assert_eq!(decoded, snapshot);

    let card = machine.apply_control(conn, T0 + 10).unwrap();
    let snapshot = machine.snapshot(T0 + 10);
    let expected_card = format!(
        r#"{{"requests":[{{"id":"request-2","deviceId":"device-a","deviceName":"phone-a","kind":"control","expiresAt":{}}}],"session":{{"id":"session-1","deviceId":"device-a","deviceName":"phone-a","startedAt":{},"control":false}}}}"#,
        T0 + 10 + REQUEST_TTL_MS,
        T0
    );
    assert_eq!(serde_json::to_string(&snapshot).unwrap(), expected_card);

    let granted = match machine.decide(&card.id, true, T0 + 20).unwrap() {
        Decision::ControlGranted(session) => session,
        other => panic!("expected ControlGranted, got {other:?}"),
    };
    assert_eq!(granted.id, "session-1");
    assert_eq!(granted.started_at, T0);
    assert!(granted.control);
    let snapshot = machine.snapshot(T0 + 20);
    let expected_control = format!(
        r#"{{"requests":[],"session":{{"id":"session-1","deviceId":"device-a","deviceName":"phone-a","startedAt":{},"control":true}}}}"#,
        T0
    );
    assert_eq!(serde_json::to_string(&snapshot).unwrap(), expected_control);
}

// ---------------------------------------------------------------------------
// 30 second deadline, exact boundary, resends are not renewals
// ---------------------------------------------------------------------------

#[test]
fn request_expires_exactly_at_its_30_second_deadline() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    assert_eq!(request.expires_at, T0 + 30_000);

    assert_eq!(machine.expire(T0 + 29_999), None);
    assert_eq!(
        machine.snapshot(T0 + 29_999).requests,
        vec![request.clone()]
    );
    assert_eq!(machine.expire(T0 + 30_000), Some(request.clone()));
    assert_eq!(machine.snapshot(T0 + 30_000), empty_state());
    assert_eq!(machine.expire(T0 + 30_000), None);
}

#[test]
fn snapshot_at_exact_deadline_drops_the_expired_card() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    assert_eq!(machine.snapshot(T0 + 29_999).requests, vec![request]);
    assert_eq!(machine.snapshot(T0 + 30_000), empty_state());
}

#[test]
fn decision_at_exact_deadline_is_expired_and_burns_the_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    assert_eq!(
        machine.decide(&request.id, true, T0 + 30_000),
        Err(RemoteError::Expired)
    );
    assert_eq!(machine.snapshot(T0 + 30_000), empty_state());
    assert_eq!(
        machine.apply_view(conn, T0 + 30_000),
        Err(RemoteError::AttemptUsed)
    );
}

#[test]
fn decision_one_millisecond_before_deadline_still_grants() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    match machine.decide(&request.id, true, T0 + 29_999).unwrap() {
        Decision::ViewGranted(session) => {
            assert_eq!(session.started_at, T0 + 29_999);
            assert!(!session.control);
        }
        other => panic!("expected ViewGranted, got {other:?}"),
    }
}

#[test]
fn resending_same_view_card_keeps_id_and_deadline() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let first = machine.apply_view(conn, T0).unwrap();
    let again = machine.apply_view(conn, T0 + 25_000).unwrap();
    assert_eq!(again, first);
    assert_eq!(again.id, "request-1");
    assert_eq!(again.expires_at, T0 + 30_000);
    assert_eq!(
        machine.decide(&first.id, true, T0 + 30_000),
        Err(RemoteError::Expired)
    );
    assert_eq!(
        machine.apply_view(conn, T0 + 30_001),
        Err(RemoteError::AttemptUsed)
    );
}

#[test]
fn resending_same_control_card_keeps_id_and_deadline_then_expires_without_losing_view() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let first = machine.apply_control(conn, T0 + 100).unwrap();
    let again = machine.apply_control(conn, T0 + 20_000).unwrap();
    assert_eq!(again, first);
    assert_eq!(first.id, "request-2");
    assert_eq!(first.expires_at, T0 + 100 + 30_000);
    assert_eq!(
        machine.decide(&first.id, true, T0 + 30_100),
        Err(RemoteError::Expired)
    );
    let snapshot = machine.snapshot(T0 + 30_100);
    assert_eq!(snapshot.requests, vec![]);
    let session = snapshot.session.expect("viewing session remains");
    assert_eq!(session.id, view.id);
    assert!(!session.control);
    assert_eq!(
        machine.apply_control(conn, T0 + 30_101),
        Err(RemoteError::AttemptUsed)
    );
}

// ---------------------------------------------------------------------------
// Single card per kind per connection, single pending card / session globally
// ---------------------------------------------------------------------------

#[test]
fn denied_view_burns_connection_attempt_and_second_decision_is_not_found() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let request = machine.apply_view(conn, T0).unwrap();
    assert_eq!(
        machine.decide(&request.id, false, T0 + 1),
        Ok(Decision::Denied)
    );
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    assert_eq!(
        machine.decide(&request.id, true, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.apply_view(conn, T0 + 2),
        Err(RemoteError::AttemptUsed)
    );
}

#[test]
fn denied_view_on_a_reconnected_connection_can_ask_again() {
    let mut machine = machine();
    let conn1 = open(&mut machine, "device-a", 1);
    let first = machine.apply_view(conn1, T0).unwrap();
    assert_eq!(machine.decide(&first.id, false, T0), Ok(Decision::Denied));
    let conn2 = open(&mut machine, "device-a", 1);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    let second = machine.apply_view(conn2, T0 + 1).unwrap();
    assert_eq!(second.id, "request-2");
    assert_eq!(second.device_id, "device-a");
}

#[test]
fn control_request_before_view_is_rejected_without_burning_the_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    assert_eq!(
        machine.apply_control(conn, T0),
        Err(RemoteError::NotViewing)
    );
    assert_eq!(machine.snapshot(T0), empty_state());

    let view = grant_view(&mut machine, conn, T0 + 1);
    assert_eq!(view.id, "session-1");
    let card = machine.apply_control(conn, T0 + 2).unwrap();
    assert_eq!(card.id, "request-2");
    match machine.decide(&card.id, true, T0 + 2).unwrap() {
        Decision::ControlGranted(session) => assert!(session.control),
        other => panic!("expected ControlGranted, got {other:?}"),
    }
}

#[test]
fn other_connection_cannot_bump_a_pending_card_and_keeps_its_own_attempt() {
    let mut machine = machine();
    let conn_a = open_as(&mut machine, "device-a", "phone-a", 1);
    let conn_b = open_as(&mut machine, "device-b", "phone-b", 1);
    let conn_a2 = open_as(&mut machine, "device-a", "phone-a", 1);

    let request = machine.apply_view(conn_a, T0).unwrap();
    assert_eq!(
        machine.apply_view(conn_b, T0).unwrap_err(),
        RemoteError::Busy
    );
    assert_eq!(
        machine.apply_view(conn_a2, T0).unwrap_err(),
        RemoteError::Busy
    );
    assert_eq!(machine.snapshot(T0).requests, vec![request.clone()]);

    // Busy rejections did not consume conn_b's single view attempt.
    assert_eq!(
        machine.decide(&request.id, false, T0 + 1),
        Ok(Decision::Denied)
    );
    let second = machine.apply_view(conn_b, T0 + 2).unwrap();
    assert_eq!(second.id, "request-2");
    assert_eq!(second.device_id, "device-b");
    assert_eq!(second.device_name, "phone-b");
}

#[test]
fn other_connection_cannot_bump_the_viewing_session() {
    let mut machine = machine();
    let conn_a = open_as(&mut machine, "device-a", "phone-a", 1);
    let view = grant_view(&mut machine, conn_a, T0);
    let conn_b = open_as(&mut machine, "device-b", "phone-b", 1);

    assert_eq!(
        machine.apply_view(conn_b, T0 + 1).unwrap_err(),
        RemoteError::Busy
    );
    assert_eq!(
        machine.apply_control(conn_b, T0 + 1).unwrap_err(),
        RemoteError::NotViewing
    );
    let snapshot = machine.snapshot(T0 + 1);
    assert!(snapshot.requests.is_empty());
    let session = snapshot.session.expect("session stays");
    assert_eq!(session.id, view.id);
    assert_eq!(session.device_id, "device-a");
    assert!(!session.control);

    // The original connection still controls its own session.
    let card = machine.apply_control(conn_a, T0 + 2).unwrap();
    match machine.decide(&card.id, true, T0 + 2).unwrap() {
        Decision::ControlGranted(session) => assert_eq!(session.id, view.id),
        other => panic!("expected ControlGranted, got {other:?}"),
    }
}

#[test]
fn same_device_second_connection_gets_no_permission_and_cannot_displace() {
    let mut machine = machine();
    let (conn_a, session) = controlling(&mut machine, T0);
    let conn_a2 = open_as(&mut machine, "device-a", "phone-a", 1);

    assert_eq!(
        machine.apply_view(conn_a2, T0 + 1).unwrap_err(),
        RemoteError::Busy
    );
    assert_eq!(
        machine.apply_control(conn_a2, T0 + 1).unwrap_err(),
        RemoteError::NotViewing
    );
    assert_eq!(
        machine.approve_batch(conn_a2, &batch(&session.id, 1, 1), T0 + 1),
        Err(RemoteError::StaleSession)
    );
    assert!(machine.pending_cleanup().is_none());
    assert!(machine.snapshot(T0 + 1).session.unwrap().control);

    assert_eq!(
        machine.approve_batch(conn_a, &batch(&session.id, 1, 1), T0 + 2),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 1
        })
    );
}

#[test]
fn denied_control_keeps_viewing_and_burns_the_control_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let card = machine.apply_control(conn, T0 + 10).unwrap();
    assert_eq!(
        machine.decide(&card.id, false, T0 + 10),
        Ok(Decision::Denied)
    );

    let snapshot = machine.snapshot(T0 + 11);
    assert!(snapshot.requests.is_empty());
    let session = snapshot.session.expect("viewing stays");
    assert_eq!(session.id, view.id);
    assert!(!session.control);
    assert_eq!(
        machine.apply_control(conn, T0 + 11).unwrap_err(),
        RemoteError::AttemptUsed
    );
    assert_eq!(
        machine.decide(&card.id, true, T0 + 12),
        Err(RemoteError::NotFound)
    );
}

#[test]
fn duplicate_decision_on_granted_request_is_not_found() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view_card = machine.apply_view(conn, T0).unwrap();
    assert!(matches!(
        machine.decide(&view_card.id, true, T0).unwrap(),
        Decision::ViewGranted(_)
    ));
    assert_eq!(
        machine.decide(&view_card.id, true, T0 + 1),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.decide(&view_card.id, false, T0 + 2),
        Err(RemoteError::NotFound)
    );

    let control_card = machine.apply_control(conn, T0 + 3).unwrap();
    assert!(matches!(
        machine.decide(&control_card.id, true, T0 + 3).unwrap(),
        Decision::ControlGranted(_)
    ));
    assert_eq!(
        machine.decide(&control_card.id, true, T0 + 4),
        Err(RemoteError::NotFound)
    );
    assert!(machine.snapshot(T0 + 4).session.unwrap().control);
}

#[test]
fn decision_without_a_pending_request_is_not_found() {
    let mut machine = machine();
    assert_eq!(
        machine.decide("request-1", true, T0),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.decide("anything", false, T0),
        Err(RemoteError::NotFound)
    );
}

// ---------------------------------------------------------------------------
// AI / remote exclusive input ownership and preemption orders
// ---------------------------------------------------------------------------

#[test]
fn ai_acquire_release_roundtrip_and_old_release_is_rejected() {
    let mut machine = machine();
    let first = machine.acquire_ai("task-1", T0).unwrap();
    assert!(first.cleanup.is_none());
    assert_eq!(machine.acquire_ai("task-2", T0), Err(RemoteError::Busy));
    assert_eq!(
        machine.release_ai("task-2", first.instance),
        Err(RemoteError::NotHolder)
    );
    assert_eq!(machine.release_ai("task-1", first.instance), Ok(()));

    let second = machine.acquire_ai("task-2", T0 + 1).unwrap();
    assert!(second.cleanup.is_none());
    // An old release can never affect the newer holder.
    assert_eq!(
        machine.release_ai("task-1", first.instance),
        Err(RemoteError::NotHolder)
    );
    assert_eq!(machine.acquire_ai("task-3", T0 + 2), Err(RemoteError::Busy));
    assert_eq!(machine.release_ai("task-2", second.instance), Ok(()));
    assert_eq!(
        machine.release_ai("task-2", second.instance),
        Err(RemoteError::NotHolder)
    );
}

#[test]
fn preempt_order_remote_control_first_then_ai_waits_for_cleanup() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    assert_eq!(machine.acquire_ai("task-1", T0 + 1), Err(RemoteError::Busy));

    let order = machine.take_back(&session.id, T0 + 2).unwrap().unwrap();
    assert_eq!(order.actions, take_back_control(CleanupActions::NONE));
    let mut executor = FakeExecutor::default();
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 3),
        Err(RemoteError::CleanupPending)
    );
    assert!(executor.nothing_done());
    executor.execute(&order);
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 4),
        Err(RemoteError::CleanupPending)
    );
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    let grant = machine.acquire_ai("task-1", T0 + 5).unwrap();
    assert!(grant.cleanup.is_none());

    // Viewing survived take-back; control is gone and old batches are rejected.
    let snapshot = machine.snapshot(T0 + 5);
    let kept = snapshot.session.expect("viewing stays after take-back");
    assert_eq!(kept.id, session.id);
    assert!(!kept.control);
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 5),
        Err(RemoteError::NotControlling)
    );
}

#[test]
fn preempt_order_ai_first_blocks_control_but_not_viewing_then_releases() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let grant = machine.acquire_ai("task-1", T0).unwrap();
    assert!(grant.cleanup.is_none());

    // Viewing does not use the input slot.
    let view_card = machine.apply_view(conn, T0 + 1).unwrap();
    match machine.decide(&view_card.id, true, T0 + 1).unwrap() {
        Decision::ViewGranted(session) => assert!(!session.control),
        other => panic!("expected ViewGranted while AI holds input, got {other:?}"),
    }
    assert_eq!(machine.apply_control(conn, T0 + 2), Err(RemoteError::Busy));
    assert!(machine.snapshot(T0 + 2).requests.is_empty());

    assert_eq!(machine.release_ai("task-1", grant.instance), Ok(()));
    let card = machine.apply_control(conn, T0 + 3).unwrap();
    match machine.decide(&card.id, true, T0 + 3).unwrap() {
        Decision::ControlGranted(session) => assert!(session.control),
        other => panic!("expected ControlGranted after AI release, got {other:?}"),
    }
}

#[test]
fn ai_take_during_pending_control_card_cancels_the_card_immediately() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let card = machine.apply_control(conn, T0 + 10).unwrap();
    assert_eq!(card.id, "request-2");

    let grant = machine.acquire_ai("task-1", T0 + 20).unwrap();
    let order = grant.cleanup.expect("cancelled control card cleanup");
    assert_eq!(order.cleanup_id, "cleanup-1");
    assert_eq!(order.session_id.as_deref(), Some(view.id.as_str()));
    assert_eq!(
        order.actions,
        CleanupActions {
            cancel_pending_request: true,
            clear_input_queue: false,
            release_pointer: false,
            stop_view: false,
        }
    );
    assert!(machine.snapshot(T0 + 20).requests.is_empty());

    // Late approval of the cancelled card is invalid and cannot grant control.
    assert_eq!(
        machine.decide(&card.id, true, T0 + 21),
        Err(RemoteError::NotFound)
    );
    let snapshot = machine.snapshot(T0 + 21);
    let session = snapshot.session.expect("viewing stays");
    assert_eq!(session.id, view.id);
    assert!(!session.control);

    // Executing and confirming the card-cancel cleanup leaves AI holding the input slot.
    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(executor.cancel_pending, 1);
    assert_eq!(executor.total(), 1);
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    assert_eq!(machine.release_ai("task-1", grant.instance), Ok(()));
}

// ---------------------------------------------------------------------------
// Local take-back (computer button / physical mouse / Esc)
// ---------------------------------------------------------------------------

#[test]
fn host_mouse_esc_or_button_take_back_keeps_viewing_and_blocks_until_cleanup() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let mut executor = FakeExecutor::default();

    let order = machine.take_back(&session.id, T0 + 2).unwrap().unwrap();
    assert_eq!(order.cleanup_id, "cleanup-1");
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(
        order.actions,
        CleanupActions {
            cancel_pending_request: false,
            clear_input_queue: true,
            release_pointer: true,
            stop_view: false,
        }
    );

    // Take-back keeps viewing but control and batches are gone.
    let snapshot = machine.snapshot(T0 + 2);
    assert!(snapshot.requests.is_empty());
    let kept = snapshot.session.expect("still viewing after take-back");
    assert_eq!(kept.id, session.id);
    assert!(!kept.control);
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    assert!(executor.nothing_done());

    // Repeating take-back or using an unknown session id is harmless.
    assert_eq!(machine.take_back(&session.id, T0 + 3), Ok(None));
    assert_eq!(
        machine.take_back("missing", T0 + 3),
        Err(RemoteError::NotFound)
    );

    executor.execute(&order);
    assert_eq!(
        (
            executor.cancel_pending,
            executor.clear_input_queue,
            executor.release_pointer,
            executor.stop_view
        ),
        (0, 1, 1, 0)
    );
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    // Repeating the confirmation is a no-op.
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    assert!(executor.batches == 0);
}

#[test]
fn take_back_with_pending_control_card_cancels_card_and_burns_control_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let card = machine.apply_control(conn, T0 + 10).unwrap();

    let order = machine.take_back(&view.id, T0 + 11).unwrap().unwrap();
    assert_eq!(
        order.actions,
        CleanupActions {
            cancel_pending_request: true,
            clear_input_queue: true,
            release_pointer: false,
            stop_view: false,
        }
    );
    let snapshot = machine.snapshot(T0 + 11);
    assert!(snapshot.requests.is_empty());
    let kept = snapshot.session.expect("view stays");
    assert_eq!(kept.id, view.id);
    assert!(!kept.control);
    assert_eq!(
        machine.decide(&card.id, true, T0 + 12),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.apply_control(conn, T0 + 13).unwrap_err(),
        RemoteError::AttemptUsed
    );
}

#[test]
fn take_back_without_control_is_a_noop_and_does_not_burn_control_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    assert_eq!(machine.take_back(&view.id, T0 + 1), Ok(None));
    assert!(machine.pending_cleanup().is_none());
    let card = machine.apply_control(conn, T0 + 2).unwrap();
    assert_eq!(card.kind, RemoteAsk::Control);
}

// ---------------------------------------------------------------------------
// Stop / disconnect / transport failure / revoke / rebind
// ---------------------------------------------------------------------------

#[test]
fn stop_controlling_session_clears_everything_and_emits_full_cleanup() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let mut executor = FakeExecutor::default();

    let order = machine.stop(&session.id, T0 + 1).unwrap();
    assert_eq!(order.cleanup_id, "cleanup-1");
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    assert_eq!(
        machine.stop(&session.id, T0 + 2),
        Err(RemoteError::NotFound)
    );

    // No residue: old session batches, take-back and new control are blocked.
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    assert_eq!(
        machine.take_back(&session.id, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 2),
        Err(RemoteError::CleanupPending)
    );
    assert!(executor.nothing_done());

    executor.execute(&order);
    assert_eq!(
        (
            executor.cancel_pending,
            executor.clear_input_queue,
            executor.release_pointer,
            executor.stop_view
        ),
        (1, 1, 1, 1)
    );
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    let grant = machine.acquire_ai("task-1", T0 + 3).unwrap();
    assert!(grant.cleanup.is_none());
    assert_eq!(executor.batches, 0);
}

#[test]
fn stop_viewing_only_session_emits_full_cleanup_and_old_connection_burns_attempt() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let order = machine.stop(&view.id, T0 + 1).unwrap();
    assert_eq!(order.session_id.as_deref(), Some(view.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());

    assert_eq!(
        machine.apply_view(conn, T0 + 2).unwrap_err(),
        RemoteError::AttemptUsed
    );
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));

    let conn2 = open(&mut machine, "device-a", 1);
    assert_eq!(
        machine.apply_control(conn2, T0 + 3).unwrap_err(),
        RemoteError::NotViewing
    );
    let view2 = grant_view(&mut machine, conn2, T0 + 4);
    assert_eq!(view2.id, "session-2");
}

#[test]
fn stop_with_pending_control_card_cancels_the_card_and_keeps_no_residue() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let card = machine.apply_control(conn, T0 + 10).unwrap();
    let order = machine.stop(&view.id, T0 + 11).unwrap();
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 11), empty_state());
    assert_eq!(
        machine.decide(&card.id, true, T0 + 12),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&view.id, 1, 1), T0 + 12),
        Err(RemoteError::NotControlling)
    );
}

#[test]
fn disconnect_controlling_connection_emits_full_cleanup_and_closes_connection() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let order = machine.disconnect(conn, T0 + 1).unwrap().unwrap();
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());

    assert_eq!(machine.disconnect(conn, T0 + 2), Ok(None));
    assert_eq!(
        machine.apply_view(conn, T0 + 2).unwrap_err(),
        RemoteError::ConnectionClosed
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
        Err(RemoteError::ConnectionClosed)
    );
    assert_eq!(
        machine.take_back(&session.id, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 2),
        Err(RemoteError::CleanupPending)
    );

    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(
        (
            executor.clear_input_queue,
            executor.release_pointer,
            executor.stop_view
        ),
        (1, 1, 1)
    );
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    assert!(
        machine
            .acquire_ai("task-1", T0 + 3)
            .unwrap()
            .cleanup
            .is_none()
    );
}

#[test]
fn disconnect_viewing_connection_stops_view() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    let order = machine.disconnect(conn, T0 + 1).unwrap().unwrap();
    assert_eq!(order.session_id.as_deref(), Some(view.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));

    let conn2 = open(&mut machine, "device-a", 1);
    let view2 = grant_view(&mut machine, conn2, T0 + 2);
    assert_eq!(view2.id, "session-2");
}

#[test]
fn disconnect_with_only_pending_view_card_cancels_card_only() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let card = machine.apply_view(conn, T0).unwrap();
    let mut executor = FakeExecutor::default();
    let order = machine.disconnect(conn, T0 + 1).unwrap().unwrap();
    assert_eq!(order.cleanup_id, "cleanup-1");
    assert_eq!(order.session_id, None);
    assert_eq!(
        order.actions,
        CleanupActions {
            cancel_pending_request: true,
            clear_input_queue: false,
            release_pointer: false,
            stop_view: false,
        }
    );
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    assert_eq!(
        machine.decide(&card.id, true, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert!(executor.nothing_done());
    executor.execute(&order);
    assert_eq!((executor.cancel_pending, executor.total()), (1, 1));
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
}

#[test]
fn disconnect_unrelated_connection_leaves_session_and_control_untouched() {
    let mut machine = machine();
    let (conn_a, session) = controlling(&mut machine, T0);
    let conn_b = open_as(&mut machine, "device-b", "phone-b", 1);
    assert_eq!(machine.disconnect(conn_b, T0 + 1), Ok(None));
    assert!(machine.pending_cleanup().is_none());
    assert!(machine.snapshot(T0 + 1).session.unwrap().control);
    assert_eq!(
        machine.approve_batch(conn_a, &batch(&session.id, 1, 1), T0 + 2),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 1
        })
    );
}

#[test]
fn failed_channel_verification_cleans_up_like_a_disconnect() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let order = machine.transport_failed(conn, T0 + 1).unwrap().unwrap();
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());
    assert_eq!(
        machine.apply_view(conn, T0 + 2).unwrap_err(),
        RemoteError::ConnectionClosed
    );
}

#[test]
fn revoke_device_clears_session_and_blocks_old_connection_and_new_open() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let order = machine
        .revoke_device("device-a", 1, T0 + 1)
        .unwrap()
        .unwrap();
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());

    assert_eq!(
        machine.apply_view(conn, T0 + 1).unwrap_err(),
        RemoteError::DeviceRevoked
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 1),
        Err(RemoteError::DeviceRevoked)
    );
    assert_eq!(
        machine.open_connection("device-a", "phone-a", 1),
        Err(RemoteError::DeviceRevoked)
    );
    assert_eq!(machine.revoke_device("device-a", 1, T0 + 2), Ok(None));
    assert_eq!(
        machine.revoke_device("missing", 1, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 2),
        Err(RemoteError::CleanupPending)
    );

    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));

    // Another device is unaffected and starts without permission.
    let conn_b = open_as(&mut machine, "device-b", "phone-b", 1);
    assert_eq!(machine.snapshot(T0 + 3), empty_state());
    assert_eq!(
        machine.apply_control(conn_b, T0 + 3).unwrap_err(),
        RemoteError::NotViewing
    );
    let view_b = grant_view(&mut machine, conn_b, T0 + 4);
    assert_eq!(view_b.id, "session-2");
}

#[test]
fn rebind_device_bumps_generation_and_stales_old_connections() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let order = machine
        .rebind_device("device-a", 2, T0 + 1)
        .unwrap()
        .unwrap();
    assert_eq!(order.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(order.actions, CleanupActions::ALL);
    assert_eq!(machine.snapshot(T0 + 1), empty_state());

    assert_eq!(
        machine.apply_view(conn, T0 + 1).unwrap_err(),
        RemoteError::StaleGeneration
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 1),
        Err(RemoteError::StaleGeneration)
    );
    assert_eq!(
        machine.open_connection("device-a", "phone-a", 1),
        Err(RemoteError::StaleGeneration)
    );

    let conn2 = open_as(&mut machine, "device-a", "phone-a", 2);
    assert_eq!(machine.snapshot(T0 + 2), empty_state());
    assert_eq!(
        machine.apply_control(conn2, T0 + 2).unwrap_err(),
        RemoteError::NotViewing
    );

    // The old stream must finish stopping before a new view can start.
    assert_eq!(
        machine.apply_view(conn2, T0 + 3),
        Err(RemoteError::CleanupPending)
    );
    assert_eq!(
        machine.apply_control(conn2, T0 + 4).unwrap_err(),
        RemoteError::NotViewing
    );
    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    let view2 = grant_view(&mut machine, conn2, T0 + 5);
    let card = machine.apply_control(conn2, T0 + 5).unwrap();
    match machine.decide(&card.id, true, T0 + 5).unwrap() {
        Decision::ControlGranted(session) => {
            assert_eq!(session.id, view2.id);
            assert!(session.control);
        }
        other => panic!("expected ControlGranted, got {other:?}"),
    }

    // Same or older generations are rejected without touching the current state.
    assert_eq!(
        machine.rebind_device("device-a", 2, T0 + 6),
        Err(RemoteError::StaleGeneration)
    );
    assert_eq!(
        machine.rebind_device("device-a", 1, T0 + 6),
        Err(RemoteError::StaleGeneration)
    );
    assert_eq!(
        machine.rebind_device("missing", 9, T0 + 6),
        Err(RemoteError::NotFound)
    );
    assert!(machine.snapshot(T0 + 6).session.unwrap().control);
}

#[test]
fn rebind_after_revoke_allows_a_fresh_pairing_without_permission() {
    let mut machine = machine();
    let conn_old = open(&mut machine, "device-a", 1);
    assert_eq!(machine.revoke_device("device-a", 1, T0), Ok(None));
    assert_eq!(
        machine.open_connection("device-a", "phone", 1),
        Err(RemoteError::DeviceRevoked)
    );
    assert_eq!(machine.rebind_device("device-a", 2, T0 + 1), Ok(None));
    let conn_new = open_as(&mut machine, "device-a", "phone-a", 2);
    assert_eq!(
        machine.apply_view(conn_old, T0 + 2).unwrap_err(),
        RemoteError::StaleGeneration
    );
    assert_eq!(
        machine.apply_control(conn_new, T0 + 2).unwrap_err(),
        RemoteError::NotViewing
    );
    let view = grant_view(&mut machine, conn_new, T0 + 3);
    assert_eq!(view.id, "session-1");
    assert!(!view.control);
}

// ---------------------------------------------------------------------------
// Reconnect and restart never inherit authority
// ---------------------------------------------------------------------------

#[test]
fn reconnect_after_stop_starts_without_permission_and_must_apply_again() {
    let mut machine = machine();
    let conn1 = open(&mut machine, "device-a", 1);
    let session1 = grant_view(&mut machine, conn1, T0);
    grant_control(&mut machine, conn1, T0 + 1);
    let order = machine.stop(&session1.id, T0 + 2).unwrap();
    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));

    let conn2 = open(&mut machine, "device-a", 1);
    assert_eq!(machine.snapshot(T0 + 3), empty_state());
    assert_eq!(
        machine.apply_control(conn2, T0 + 3).unwrap_err(),
        RemoteError::NotViewing
    );
    assert_eq!(
        machine.approve_batch(conn2, &batch(&session1.id, 1, 1), T0 + 3),
        Err(RemoteError::NotControlling)
    );
    // The old connection still cannot prompt again for view: its one attempt
    // for this connection was already spent on the stopped session.
    assert_eq!(
        machine.apply_view(conn1, T0 + 4).unwrap_err(),
        RemoteError::AttemptUsed
    );
    let view2 = grant_view(&mut machine, conn2, T0 + 5);
    assert_ne!(view2.id, session1.id);
    let control2 = grant_control(&mut machine, conn2, T0 + 6);
    assert!(control2.control);

    // While the new session is alive, the old connection is blocked as well.
    assert_eq!(
        machine.apply_view(conn1, T0 + 7).unwrap_err(),
        RemoteError::Busy
    );
    assert_eq!(
        machine.apply_control(conn1, T0 + 7).unwrap_err(),
        RemoteError::NotViewing
    );
}

#[test]
fn restart_clears_all_authority_and_never_reuses_ids() {
    let ids = SharedIds::new();
    let (old_conn, old_session) = {
        let mut first = RemoteSessions::new(ids.clone());
        let conn = open(&mut first, "device-a", 1);
        let view = grant_view(&mut first, conn, T0);
        let card = first.apply_control(conn, T0 + 1).unwrap();
        assert_eq!(card.id, "request-2");
        match first.decide(&card.id, true, T0 + 1).unwrap() {
            Decision::ControlGranted(session) => {
                assert_eq!(session.id, view.id);
                assert!(session.control);
                (conn, session)
            }
            other => panic!("expected ControlGranted, got {other:?}"),
        }
    };

    // Restart: a brand new state machine sharing only the persistent id counters.
    let mut second = RemoteSessions::new(ids.clone());
    assert_eq!(second.snapshot(T0 + 2), empty_state());
    assert_eq!(
        second.decide("request-1", true, T0 + 2),
        Err(RemoteError::NotFound)
    );
    assert_eq!(
        second.apply_view(old_conn, T0 + 2).unwrap_err(),
        RemoteError::UnknownConnection
    );
    assert_eq!(
        second.disconnect(old_conn, T0 + 2),
        Err(RemoteError::UnknownConnection)
    );
    assert_eq!(
        second.finish_cleanup("cleanup-1"),
        Err(RemoteError::UnknownCleanup)
    );

    let conn = open(&mut second, "device-a", 1);
    assert_eq!(machine_state(&mut second, T0 + 2), empty_state());
    assert_eq!(
        second.approve_batch(conn, &batch(&old_session.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    let view = grant_view(&mut second, conn, T0 + 3);
    assert_eq!(view.id, "session-2");
    let card = second.apply_control(conn, T0 + 4).unwrap();
    assert_eq!(card.id, "request-4");
    assert_ne!(card.id, "request-1");
    assert_ne!(card.id, "request-2");
}

fn machine_state(machine: &mut RemoteSessions<SharedIds>, now: u64) -> RemoteStateSnapshot {
    machine.snapshot(now)
}

// ---------------------------------------------------------------------------
// Batch approval: sequence, counts, corruption, foreign/old sessions, queued
// ---------------------------------------------------------------------------

#[test]
fn batch_requires_an_active_control_grant() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let executor = FakeExecutor::default();
    assert_eq!(
        machine.approve_batch(conn, &batch("anything", 1, 1), T0),
        Err(RemoteError::NotControlling)
    );
    assert!(executor.nothing_done());

    let view = grant_view(&mut machine, conn, T0 + 1);
    assert_eq!(
        machine.approve_batch(conn, &batch(&view.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    let corrupt = BatchSummary {
        session_id: &view.id,
        seq: 1,
        event_count: 0,
        valid: false,
    };
    assert_eq!(
        machine.approve_batch(conn, &corrupt, T0 + 3),
        Err(RemoteError::NotControlling)
    );
    // A rejected batch without control cannot revoke anything or create cleanup work.
    assert!(machine.pending_cleanup().is_none());
    assert!(machine.snapshot(T0 + 3).session.unwrap().control == false);
    assert!(executor.nothing_done());
}

#[test]
fn approved_batches_consume_each_sequence_once_and_duplicates_are_dropped() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let mut executor = FakeExecutor::default();

    let first = machine
        .approve_batch(conn, &batch(&session.id, 1, 1), T0 + 1)
        .unwrap();
    assert_eq!(
        first,
        BatchApproval::Approved {
            seq: 1,
            event_count: 1
        }
    );
    executor.execute_batch(&machine, conn, &session.id, first);

    let second = machine
        .approve_batch(conn, &batch(&session.id, 2, 64), T0 + 2)
        .unwrap();
    assert_eq!(
        second,
        BatchApproval::Approved {
            seq: 2,
            event_count: 64
        }
    );
    executor.execute_batch(&machine, conn, &session.id, second);
    assert_eq!((executor.batches, executor.events), (2, 65));

    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 3),
        Ok(BatchApproval::Duplicate)
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 2, 64), T0 + 4),
        Ok(BatchApproval::Duplicate)
    );
    assert_eq!((executor.batches, executor.events), (2, 65));
    assert!(machine.snapshot(T0 + 4).session.unwrap().control);

    // Duplicates did not consume a sequence number, so 3 is still next.
    let third = machine
        .approve_batch(conn, &batch(&session.id, 3, 1), T0 + 5)
        .unwrap();
    assert_eq!(
        third,
        BatchApproval::Approved {
            seq: 3,
            event_count: 1
        }
    );
    assert!(machine.pending_cleanup().is_none());
}

#[test]
fn batch_event_count_boundary_64_ok_and_65_revokes() {
    let mut ok_machine = machine();
    let (ok_conn, ok_session) = controlling(&mut ok_machine, T0);
    assert_eq!(
        ok_machine.approve_batch(ok_conn, &batch(&ok_session.id, 1, 64), T0 + 1),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 64
        })
    );

    let mut bad_machine = machine();
    let (bad_conn, bad_session) = controlling(&mut bad_machine, T0);
    let outcome = bad_machine
        .approve_batch(bad_conn, &batch(&bad_session.id, 1, 65), T0 + 1)
        .unwrap();
    match outcome {
        BatchApproval::ControlRevoked { reason, cleanup } => {
            assert_eq!(reason, BatchRevokeReason::Corrupt);
            assert_eq!(
                cleanup.actions,
                CleanupActions {
                    cancel_pending_request: false,
                    clear_input_queue: true,
                    release_pointer: true,
                    stop_view: false,
                }
            );
        }
        other => panic!("expected ControlRevoked, got {other:?}"),
    }
    let snapshot = bad_machine.snapshot(T0 + 1);
    let kept = snapshot.session.expect("viewing kept after revoke");
    assert_eq!(kept.id, bad_session.id);
    assert!(!kept.control);
}

#[test]
fn first_batch_skipping_sequence_one_revokes_control_and_emits_cleanup() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let mut executor = FakeExecutor::default();
    let outcome = machine
        .approve_batch(conn, &batch(&session.id, 2, 1), T0 + 1)
        .unwrap();
    let cleanup = match outcome {
        BatchApproval::ControlRevoked { reason, cleanup } => {
            assert_eq!(reason, BatchRevokeReason::Gap);
            cleanup
        }
        other => panic!("expected ControlRevoked, got {other:?}"),
    };
    assert_eq!(cleanup.cleanup_id, "cleanup-1");
    assert_eq!(cleanup.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(cleanup.actions, take_back_control(CleanupActions::NONE));
    executor.execute(&cleanup);

    let snapshot = machine.snapshot(T0 + 1);
    let kept = snapshot.session.expect("viewing kept after gap revoke");
    assert_eq!(kept.id, session.id);
    assert!(!kept.control);
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 2),
        Err(RemoteError::CleanupPending)
    );
    assert_eq!(executor.batches, 0);

    assert_eq!(machine.finish_cleanup(&cleanup.cleanup_id), Ok(()));
    assert!(machine.acquire_ai("task-1", T0 + 3).is_ok());
}

#[test]
fn gap_after_an_approved_batch_revokes_control_and_releases_keys() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 1),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 1
        })
    );
    let outcome = machine
        .approve_batch(conn, &batch(&session.id, 3, 1), T0 + 2)
        .unwrap();
    match outcome {
        BatchApproval::ControlRevoked { reason, cleanup } => {
            assert_eq!(reason, BatchRevokeReason::Gap);
            assert_eq!(cleanup.actions, take_back_control(CleanupActions::NONE));
        }
        other => panic!("expected ControlRevoked, got {other:?}"),
    }
    let snapshot = machine.snapshot(T0 + 2);
    let kept = snapshot.session.expect("viewing kept");
    assert!(!kept.control);
    assert!(snapshot.requests.is_empty());
}

#[test]
fn invalid_summaries_from_the_current_controller_revoke_control() {
    let cases: [(u64, usize, bool); 5] = [
        (1, 1, false),                      // validation flag false
        (1, 0, true),                       // empty batch
        (0, 1, true),                       // sequence numbers start at 1
        (JS_MAX_SAFE_INTEGER + 1, 1, true), // outside JS safe integer range
        (2, 65, true),                      // oversized and out of sequence
    ];
    for (seq, event_count, valid) in cases {
        let mut machine = machine();
        let (conn, session) = controlling(&mut machine, T0);
        let bad = BatchSummary {
            session_id: &session.id,
            seq,
            event_count,
            valid,
        };
        let outcome = machine.approve_batch(conn, &bad, T0 + 1).unwrap();
        match outcome {
            BatchApproval::ControlRevoked { reason, cleanup } => {
                assert_eq!(reason, BatchRevokeReason::Corrupt);
                assert_eq!(cleanup.actions, take_back_control(CleanupActions::NONE));
            }
            other => panic!("case seq={seq} count={event_count} valid={valid}: got {other:?}"),
        }
        let snapshot = machine.snapshot(T0 + 1);
        let kept = snapshot.session.expect("viewing kept after corrupt batch");
        assert_eq!(kept.id, session.id);
        assert!(!kept.control);
        assert_eq!(
            machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
            Err(RemoteError::NotControlling)
        );
    }
}

#[test]
fn foreign_or_old_session_batches_cannot_affect_the_current_session() {
    let mut machine = machine();
    let (conn_a, session_a) = controlling(&mut machine, T0);
    let conn_b = open_as(&mut machine, "device-b", "phone-b", 1);
    let mut executor = FakeExecutor::default();

    // Another live connection claiming the current session id, even with a corrupt batch,
    // is rejected and cannot revoke or advance the real controller.
    assert_eq!(
        machine.approve_batch(conn_b, &batch(&session_a.id, 1, 1), T0 + 1),
        Err(RemoteError::StaleSession)
    );
    let bad_foreign = BatchSummary {
        session_id: &session_a.id,
        seq: 1,
        event_count: 0,
        valid: false,
    };
    assert_eq!(
        machine.approve_batch(conn_b, &bad_foreign, T0 + 2),
        Err(RemoteError::StaleSession)
    );
    assert!(machine.pending_cleanup().is_none());
    assert!(machine.snapshot(T0 + 2).session.unwrap().control);
    assert!(executor.nothing_done());

    assert_eq!(
        machine.approve_batch(conn_a, &batch(&session_a.id, 1, 1), T0 + 3),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 1
        })
    );

    // Replace session-1 with session-2 on a new connection.
    let stop = machine.stop(&session_a.id, T0 + 4).unwrap();
    executor.execute(&stop);
    assert_eq!(machine.finish_cleanup(&stop.cleanup_id), Ok(()));
    let conn_c = open_as(&mut machine, "device-c", "phone-c", 1);
    let view_c = grant_view(&mut machine, conn_c, T0 + 5);
    let session_c = grant_control(&mut machine, conn_c, T0 + 6);
    assert_ne!(session_c.id, session_a.id);
    assert_eq!(session_c.id, view_c.id);

    // Old session id from the new controller, and current session id from a foreign
    // connection, are both stale and leave session-2 control + sequence untouched.
    assert_eq!(
        machine.approve_batch(conn_c, &batch(&session_a.id, 1, 1), T0 + 7),
        Err(RemoteError::StaleSession)
    );
    assert_eq!(
        machine.approve_batch(conn_b, &batch(&session_c.id, 1, 1), T0 + 8),
        Err(RemoteError::StaleSession)
    );
    assert!(machine.snapshot(T0 + 8).session.unwrap().control);
    assert_eq!(
        machine.approve_batch(conn_c, &batch(&session_c.id, 1, 1), T0 + 9),
        Ok(BatchApproval::Approved {
            seq: 1,
            event_count: 1
        })
    );
}

#[test]
fn approved_but_not_executed_batches_die_on_take_back_and_stay_dead() {
    let mut m = machine();
    let (conn, session) = controlling(&mut m, T0);
    let first = m
        .approve_batch(conn, &batch(&session.id, 1, 2), T0 + 1)
        .unwrap();
    let second = m
        .approve_batch(conn, &batch(&session.id, 2, 3), T0 + 1)
        .unwrap();
    assert!(m.control_live(conn, &session.id));
    let order = m.take_back(&session.id, T0 + 2).unwrap().unwrap();
    let mut executor = FakeExecutor::default();
    executor.execute_batch(&m, conn, &session.id, first);
    assert!(executor.nothing_done());
    executor.execute(&order);
    m.finish_cleanup(&order.cleanup_id).unwrap();
    let stop = m.stop(&session.id, T0 + 3).unwrap();
    executor.execute(&stop);
    m.finish_cleanup(&stop.cleanup_id).unwrap();
    let (fresh, view) = controlling(&mut m, T0 + 4);
    assert!(m.control_live(fresh, &view.id));
    executor.execute_batch(&m, conn, &session.id, second);
    assert_eq!((executor.batches, executor.events), (0, 0));
}

#[test]
fn retired_identifiers_never_unlock_a_later_stop() {
    let mut m = machine();
    let (old, session) = controlling(&mut m, T0);
    let order = m.disconnect(old, T0 + 1).unwrap().unwrap();
    m.finish_cleanup(&order.cleanup_id).unwrap();
    for tick in 2..100 {
        let (c, _) = controlling(&mut m, T0 + tick);
        let done = m.disconnect(c, T0 + tick).unwrap().unwrap();
        m.finish_cleanup(&done.cleanup_id).unwrap();
    }
    let (new, _) = controlling(&mut m, T0 + 100);
    assert!(!m.control_live(old, &session.id));
    let current = m.disconnect(new, T0 + 101).unwrap().unwrap();
    assert_eq!(
        m.finish_cleanup(&order.cleanup_id),
        Err(RemoteError::UnknownCleanup)
    );
    assert_eq!(m.pending_cleanup(), Some(&current));
}

#[test]
fn queued_batches_while_control_is_invalidated_never_execute() {
    let mut machine = machine();
    let (conn, session) = controlling(&mut machine, T0);
    let mut executor = FakeExecutor::default();
    let order = machine.take_back(&session.id, T0 + 1).unwrap().unwrap();
    executor.execute(&order);

    // A batch that was already queued before take-back arrives afterwards: rejected.
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 2, 1), T0 + 2),
        Err(RemoteError::NotControlling)
    );
    assert_eq!(executor.batches, 0);
    assert_eq!(executor.events, 0);

    // Still blocked after cleanup is confirmed because control stays revoked.
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));
    assert_eq!(
        machine.approve_batch(conn, &batch(&session.id, 1, 1), T0 + 3),
        Err(RemoteError::NotControlling)
    );
    assert_eq!(executor.batches, 0);
}

// ---------------------------------------------------------------------------
// Cleanup confirmation lifecycle, old/stale confirmations, duplicate confirms
// ---------------------------------------------------------------------------

#[test]
fn cleanup_confirmation_blocks_new_control_handover_until_confirmed() {
    let mut machine = machine();
    let conn = open(&mut machine, "device-a", 1);
    let view = grant_view(&mut machine, conn, T0);
    grant_control(&mut machine, conn, T0 + 1);
    let mut executor = FakeExecutor::default();

    let order1 = machine.take_back(&view.id, T0 + 2).unwrap().unwrap();
    assert_eq!(order1.cleanup_id, "cleanup-1");
    executor.execute(&order1);

    // Stop while the take-back cleanup is still unconfirmed: the new order unions the
    // remaining actions and gets a new id; the old id is superseded.
    let order2 = machine.stop(&view.id, T0 + 3).unwrap();
    assert_eq!(order2.cleanup_id, "cleanup-2");
    assert_eq!(order2.session_id.as_deref(), Some(view.id.as_str()));
    assert_eq!(order2.actions, CleanupActions::ALL);
    assert_eq!(
        machine.finish_cleanup(&order1.cleanup_id),
        Err(RemoteError::UnknownCleanup)
    );
    assert_eq!(
        machine
            .pending_cleanup()
            .map(|order| order.cleanup_id.as_str()),
        Some("cleanup-2")
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 4),
        Err(RemoteError::CleanupPending)
    );

    // A new connection may not replace the old stream before cleanup.
    let conn2 = open(&mut machine, "device-a", 1);
    assert_eq!(
        machine.apply_view(conn2, T0 + 5),
        Err(RemoteError::CleanupPending)
    );
    assert_eq!(
        machine.apply_control(conn2, T0 + 6).unwrap_err(),
        RemoteError::NotViewing
    );

    executor.execute(&order2);
    assert_eq!(machine.finish_cleanup(&order2.cleanup_id), Ok(()));
    let view2 = grant_view(&mut machine, conn2, T0 + 7);
    assert_eq!(view2.id, "session-2");
    let card = machine.apply_control(conn2, T0 + 7).unwrap();
    match machine.decide(&card.id, true, T0 + 7).unwrap() {
        Decision::ControlGranted(session) => assert_eq!(session.id, view2.id),
        other => panic!("expected ControlGranted, got {other:?}"),
    }
    // The superseded confirmation stays rejected and never unlocks anything.
    assert_eq!(
        machine.finish_cleanup(&order1.cleanup_id),
        Err(RemoteError::UnknownCleanup)
    );
    assert_eq!(
        (
            executor.cancel_pending,
            executor.clear_input_queue,
            executor.release_pointer,
            executor.stop_view,
            executor.batches
        ),
        (1, 2, 2, 1, 0)
    );
}

#[test]
fn old_cleanup_confirmation_cannot_unlock_a_new_session() {
    let mut machine = machine();
    let mut executor = FakeExecutor::default();

    let conn1 = open_as(&mut machine, "device-a", "phone-a", 1);
    let view1 = grant_view(&mut machine, conn1, T0);
    grant_control(&mut machine, conn1, T0 + 1);
    let order1 = machine.take_back(&view1.id, T0 + 2).unwrap().unwrap();
    executor.execute(&order1);
    assert_eq!(machine.finish_cleanup(&order1.cleanup_id), Ok(()));
    let stop1 = machine.stop(&view1.id, T0 + 3).unwrap();
    executor.execute(&stop1);
    assert_eq!(machine.finish_cleanup(&stop1.cleanup_id), Ok(()));

    // New session controls and then gets taken back, producing cleanup-3.
    let conn2 = open_as(&mut machine, "device-a", "phone-a", 1);
    let view2 = grant_view(&mut machine, conn2, T0 + 4);
    grant_control(&mut machine, conn2, T0 + 5);
    let order3 = machine.take_back(&view2.id, T0 + 6).unwrap().unwrap();
    assert_eq!(order3.cleanup_id, "cleanup-3");

    // Late duplicate confirmations of old cleanups are harmless no-ops: they must not
    // clear cleanup-3 or unlock the new session's control handover.
    assert_eq!(machine.finish_cleanup(&order1.cleanup_id), Ok(()));
    assert_eq!(machine.finish_cleanup(&stop1.cleanup_id), Ok(()));
    assert_eq!(
        machine
            .pending_cleanup()
            .map(|order| order.cleanup_id.as_str()),
        Some("cleanup-3")
    );
    assert_eq!(
        machine.acquire_ai("task-1", T0 + 7),
        Err(RemoteError::CleanupPending)
    );

    // Confirming the current cleanup twice is idempotent: second call has no side effect.
    assert_eq!(machine.finish_cleanup(&order3.cleanup_id), Ok(()));
    assert!(machine.pending_cleanup().is_none());
    assert_eq!(machine.finish_cleanup(&order3.cleanup_id), Ok(()));
    assert!(machine.pending_cleanup().is_none());
    assert!(machine.acquire_ai("task-1", T0 + 8).is_ok());
    assert_eq!(
        machine.finish_cleanup("cleanup-unknown"),
        Err(RemoteError::UnknownCleanup)
    );
    assert_eq!(machine.finish_cleanup(""), Err(RemoteError::UnknownCleanup));
}

#[test]
fn late_approval_reply_for_an_old_card_cannot_grant_control_to_a_new_session() {
    let mut machine = machine();
    let conn1 = open_as(&mut machine, "device-a", "phone-a", 1);
    let _view1 = grant_view(&mut machine, conn1, T0);
    let old_card = machine.apply_control(conn1, T0 + 1).unwrap();
    assert_eq!(old_card.id, "request-2");

    // Connection disappears before deciding: cleanup-1 is emitted and confirmed.
    let order = machine.disconnect(conn1, T0 + 2).unwrap().unwrap();
    let mut executor = FakeExecutor::default();
    executor.execute(&order);
    assert_eq!(machine.finish_cleanup(&order.cleanup_id), Ok(()));

    let conn2 = open_as(&mut machine, "device-a", "phone-a", 1);
    let view2 = grant_view(&mut machine, conn2, T0 + 3);
    let new_card = machine.apply_control(conn2, T0 + 4).unwrap();
    assert_eq!(view2.id, "session-2");

    // A late allow reply carrying the old card id is NotFound and leaves session-2 alone.
    assert_eq!(
        machine.decide(&old_card.id, true, T0 + 5),
        Err(RemoteError::NotFound)
    );
    let snapshot = machine.snapshot(T0 + 5);
    let session = snapshot.session.expect("session-2 remains");
    assert_eq!(session.id, view2.id);
    assert!(!session.control);
    assert_eq!(snapshot.requests, vec![new_card.clone()]);

    match machine.decide(&new_card.id, true, T0 + 6).unwrap() {
        Decision::ControlGranted(session) => {
            assert_eq!(session.id, view2.id);
            assert!(session.control);
        }
        other => panic!("expected ControlGranted, got {other:?}"),
    }
}
