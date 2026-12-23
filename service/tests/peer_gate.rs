//! S15 offline tests for the trusted-transport gate.
//!
//! Everything here is local and deterministic: fake clock (millisecond integers), fake
//! connections (`SocketAddr` values), injected simulated WhoIs adapter and counting
//! closures. No sockets, no network, no Tailscale, no real device or profile data.

#[allow(dead_code)]
#[path = "../src/peer_gate.rs"]
mod peer_gate;

use peer_gate::*;
use std::cell::{Cell, RefCell};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

const EXPECTED: &str = "peer-node-01.tailnet.ts.net";

const VALID_ROUTES: [(&str, &str, DeviceRoute); 4] = [
    ("GET", "/v1/device/invitation", DeviceRoute::Invitation),
    ("POST", "/v1/device/pair", DeviceRoute::Pair),
    ("POST", "/v1/device/challenge", DeviceRoute::Challenge),
    ("POST", "/v1/device/prove", DeviceRoute::Prove),
];

fn v4(port: u16) -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 64, 10, 7)), port)
}

fn v4_b(port: u16) -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 64, 10, 8)), port)
}

fn v6(port: u16) -> SocketAddr {
    SocketAddr::new(
        IpAddr::V6(Ipv6Addr::new(0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 1)),
        port,
    )
}

fn fp(byte: u8) -> Fingerprint {
    [byte; 32]
}

struct FakeWhoIs {
    reply: WhoIsReply,
    calls: Cell<usize>,
    seen: RefCell<Vec<SocketAddr>>,
}

impl FakeWhoIs {
    fn new(reply: WhoIsReply) -> Self {
        Self {
            reply,
            calls: Cell::new(0),
            seen: RefCell::new(Vec::new()),
        }
    }

    fn matching() -> Self {
        Self::new(WhoIsReply::Identity(EXPECTED.to_string()))
    }
}

impl WhoIsAdapter for FakeWhoIs {
    fn lookup(&self, addr: SocketAddr) -> WhoIsReply {
        self.calls.set(self.calls.get() + 1);
        self.seen.borrow_mut().push(addr);
        self.reply.clone()
    }
}

fn counted_send<'a, R: Copy + 'a>(calls: &'a Cell<usize>, result: R) -> impl FnOnce() -> R + 'a {
    move || {
        calls.set(calls.get() + 1);
        result
    }
}

/// Open a desktop connection and verify both WhoIs and handshake at `now`.
fn verified_desktop(gate: &mut DesktopGate, addr: SocketAddr, now_ms: u64) -> DesktopConnectionId {
    let id = gate.open(addr, now_ms);
    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || now_ms), Ok(()));
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now_ms),
        Ok(())
    );
    id
}

fn verified_phone(gate: &mut PhoneGate, addr: SocketAddr, now_ms: u64) -> PhoneConnectionId {
    let id = gate.open(addr, now_ms);
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now_ms),
        Ok(())
    );
    id
}

// ---------------------------------------------------------------------------
// Desktop side
// ---------------------------------------------------------------------------

#[test]
fn desktop_verifies_whois_then_handshake_and_routes_exact_endpoints() {
    let addr = v4(41641);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 1_000;
    let id = gate.open(addr, now);
    assert_eq!(id.generation(), 1);
    assert_eq!(gate.addr(id), Some(addr));

    // Default deny during verification, even for the four valid endpoints.
    for (method, path, _) in VALID_ROUTES {
        assert_eq!(
            gate.handle_request(id, method, path, &RequestMeta::empty(), now),
            Err(DesktopError::Pending)
        );
    }

    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || now), Ok(()));
    assert_eq!(whois.calls.get(), 1);
    assert_eq!(*whois.seen.borrow(), vec![addr]);

    // WhoIs alone is not enough.
    for (method, path, _) in VALID_ROUTES {
        assert_eq!(
            gate.handle_request(id, method, path, &RequestMeta::empty(), now),
            Err(DesktopError::Pending)
        );
    }

    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Ok(())
    );

    for (method, path, route) in VALID_ROUTES {
        assert_eq!(
            gate.handle_request(id, method, path, &RequestMeta::empty(), now),
            Ok(route)
        );
    }

    // Once verified, repeated WhoIs checks are a no-op and never call the adapter again.
    let second = FakeWhoIs::new(WhoIsReply::Failed);
    assert_eq!(gate.check_whois(id, &second, || now), Ok(()));
    assert_eq!(second.calls.get(), 0);
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_verifies_handshake_then_whois() {
    let addr = v4(41642);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 2_000;
    let id = gate.open(addr, now);

    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(id, "POST", "/v1/device/pair", &RequestMeta::empty(), now),
        Err(DesktopError::Pending)
    );

    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || now), Ok(()));
    assert_eq!(whois.calls.get(), 1);
    assert_eq!(
        gate.handle_request(id, "POST", "/v1/device/pair", &RequestMeta::empty(), now),
        Ok(DeviceRoute::Pair)
    );

    // A late handshake re-delivery on a verified connection is a no-op, not a downgrade.
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(id, "POST", "/v1/device/prove", &RequestMeta::empty(), now),
        Ok(DeviceRoute::Prove)
    );
}

#[test]
fn desktop_whois_receives_original_ip_and_port_v4_and_v6() {
    let addr4 = v4(51234);
    let mut gate = DesktopGate::new(EXPECTED);
    let id = gate.open(addr4, 100);
    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || 100), Ok(()));
    assert_eq!(*whois.seen.borrow(), vec![addr4]);
    assert_eq!(whois.seen.borrow()[0].port(), 51234);
    assert_eq!(whois.seen.borrow()[0].ip(), addr4.ip());

    // IPv6: the full address including the port must be the one the server recorded.
    let addr6 = v6(60000);
    let id6 = gate.open(addr6, 100);
    let whois6 = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id6, &whois6, || 100), Ok(()));
    assert_eq!(*whois6.seen.borrow(), vec![addr6]);
    assert_eq!(whois6.seen.borrow()[0].port(), 60000);

    // Different port from the same IP is a different connection/address as passed through.
    let other_port = v4(51235);
    let id_port = gate.open(other_port, 100);
    let whois_port = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id_port, &whois_port, || 100), Ok(()));
    assert_eq!(*whois_port.seen.borrow(), vec![other_port]);
    assert_ne!(whois_port.seen.borrow()[0].port(), addr4.port());
}

#[test]
fn desktop_whois_rejections_are_terminal() {
    let cases = [
        (WhoIsReply::Failed, DesktopError::WhoIsFailed),
        (WhoIsReply::Timeout, DesktopError::WhoIsTimeout),
        (WhoIsReply::Empty, DesktopError::IdentityEmpty),
        (
            WhoIsReply::Identity(String::new()),
            DesktopError::IdentityEmpty,
        ),
        (
            WhoIsReply::Identity("   \t\n".to_string()),
            DesktopError::IdentityEmpty,
        ),
        (
            WhoIsReply::Identity("other-node.tailnet.ts.net".to_string()),
            DesktopError::IdentityMismatch,
        ),
        (
            WhoIsReply::Identity(format!("{EXPECTED} ")),
            DesktopError::IdentityMismatch,
        ),
        (
            WhoIsReply::Identity(EXPECTED.to_uppercase()),
            DesktopError::IdentityMismatch,
        ),
    ];

    for (index, (reply, expected_err)) in cases.into_iter().enumerate() {
        let addr = v4(42000 + index as u16);
        let mut gate = DesktopGate::new(EXPECTED);
        let now = 3_000;
        let id = gate.open(addr, now);
        let whois = FakeWhoIs::new(reply);
        assert_eq!(gate.check_whois(id, &whois, || now), Err(expected_err));
        assert_eq!(whois.calls.get(), 1);

        // Terminal: a complete handshake, matching WhoIs or valid request cannot recover.
        assert_eq!(
            gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
            Err(expected_err)
        );
        let retry = FakeWhoIs::matching();
        assert_eq!(gate.check_whois(id, &retry, || now), Err(expected_err));
        assert_eq!(retry.calls.get(), 0);
        assert_eq!(
            gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.to_string()), now),
            Err(expected_err)
        );
        for (method, path, _) in VALID_ROUTES {
            assert_eq!(
                gate.handle_request(id, method, path, &RequestMeta::empty(), now),
                Err(expected_err)
            );
        }
    }
}

#[test]
fn desktop_deliver_whois_success_after_handshake_verifies() {
    let addr = v4(43000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 4_000;
    let id = gate.open(addr, now);
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Ok(())
    );
    assert_eq!(
        gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.to_string()), now),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            id,
            "POST",
            "/v1/device/challenge",
            &RequestMeta::empty(),
            now
        ),
        Ok(DeviceRoute::Challenge)
    );
    // A matching duplicate is harmless. Contradictory evidence must invalidate the channel.
    assert_eq!(
        gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.into()), now),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            id,
            "POST",
            "/v1/device/challenge",
            &RequestMeta::empty(),
            now
        ),
        Ok(DeviceRoute::Challenge)
    );
}

#[test]
fn desktop_expected_identity_empty_never_matches() {
    // An empty expected identity in local policy never matches a real node identity.
    let mut gate = DesktopGate::new("");
    let now = 5_000;
    let id = gate.open(v4(44000), now);
    assert_eq!(
        gate.deliver_whois(
            id,
            WhoIsReply::Identity("peer-node-01.tailnet.ts.net".to_string()),
            now
        ),
        Err(DesktopError::IdentityMismatch)
    );
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::IdentityMismatch)
    );

    // An empty WhoIs identity is rejected as IdentityEmpty regardless of policy.
    let mut gate2 = DesktopGate::new("");
    let id2 = gate2.open(v4(44001), now);
    assert_eq!(
        gate2.deliver_whois(id2, WhoIsReply::Identity(String::new()), now),
        Err(DesktopError::IdentityEmpty)
    );
    assert_eq!(
        gate2.handle_request(
            id2,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::IdentityEmpty)
    );
}

#[test]
fn desktop_handshake_failures_and_early_data_rejected() {
    for (outcome, expected_err) in [
        (HandshakeOutcome::Failed, DesktopError::HandshakeFailed),
        (HandshakeOutcome::EarlyData, DesktopError::EarlyDataRejected),
    ] {
        let addr = v4(45000);
        let mut gate = DesktopGate::new(EXPECTED);
        let now = 6_000;
        let id = gate.open(addr, now);
        let whois = FakeWhoIs::matching();
        assert_eq!(gate.check_whois(id, &whois, || now), Ok(()));

        assert_eq!(gate.deliver_handshake(id, outcome, now), Err(expected_err));
        // Terminal even though WhoIs already passed; a later Complete cannot restore it.
        assert_eq!(
            gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
            Err(expected_err)
        );
        assert_eq!(
            gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.to_string()), now),
            Err(expected_err)
        );
        let retry = FakeWhoIs::matching();
        assert_eq!(gate.check_whois(id, &retry, || now), Err(expected_err));
        assert_eq!(retry.calls.get(), 0);
        for (method, path, _) in VALID_ROUTES {
            assert_eq!(
                gate.handle_request(id, method, path, &RequestMeta::empty(), now),
                Err(expected_err)
            );
        }
    }
}

#[test]
fn desktop_early_data_before_whois_never_queries_whois() {
    let addr = v4(46000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 7_000;
    let id = gate.open(addr, now);
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::EarlyData, now),
        Err(DesktopError::EarlyDataRejected)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &whois, || now),
        Err(DesktopError::EarlyDataRejected)
    );
    assert_eq!(whois.calls.get(), 0);
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Err(DesktopError::EarlyDataRejected)
    );
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::EarlyDataRejected)
    );
}

#[test]
fn desktop_default_deny_and_timeout_boundary() {
    let addr = v4(47000);
    let mut gate = DesktopGate::new(EXPECTED);
    let start = 10_000;
    let id = gate.open(addr, start);
    let deadline = start + VERIFY_TIMEOUT_MS;
    assert_eq!(VERIFY_TIMEOUT_MS, 5_000);

    // One millisecond before the deadline: still pending, and the lookup still runs.
    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || deadline - 1), Ok(()));
    assert_eq!(whois.calls.get(), 1);
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            deadline - 1
        ),
        Err(DesktopError::Pending)
    );

    // Exactly at the deadline verification expires, even with WhoIs already passed.
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, deadline),
        Err(DesktopError::Timeout)
    );
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            deadline
        ),
        Err(DesktopError::Timeout)
    );
    // Late replies stay rejected as Timeout and never call the adapter.
    let late = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &late, || deadline + 1),
        Err(DesktopError::Timeout)
    );
    assert_eq!(late.calls.get(), 0);
    assert_eq!(
        gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.to_string()), deadline + 1),
        Err(DesktopError::Timeout)
    );
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, deadline + 1),
        Err(DesktopError::Timeout)
    );
}

#[test]
fn desktop_timeout_before_whois_never_calls_adapter() {
    let addr = v4(47001);
    let mut gate = DesktopGate::new(EXPECTED);
    let id = gate.open(addr, 0);
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &whois, || VERIFY_TIMEOUT_MS),
        Err(DesktopError::Timeout)
    );
    assert_eq!(whois.calls.get(), 0);
    // A fresh generation at the same address starts a fresh deadline.
    let next = gate.open(addr, VERIFY_TIMEOUT_MS);
    assert_ne!(next.generation(), id.generation());
    let whois2 = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(next, &whois2, || VERIFY_TIMEOUT_MS),
        Ok(())
    );
    assert_eq!(
        gate.deliver_handshake(next, HandshakeOutcome::Complete, VERIFY_TIMEOUT_MS + 1),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            next,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            VERIFY_TIMEOUT_MS + 2
        ),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_verified_connection_is_not_expired_by_deadline() {
    let addr = v4(48000);
    let mut gate = DesktopGate::new(EXPECTED);
    let start = 20_000;
    let id = verified_desktop(&mut gate, addr, start);
    let later = start + VERIFY_TIMEOUT_MS * 100;
    assert_eq!(
        gate.handle_request(id, "POST", "/v1/device/prove", &RequestMeta::empty(), later),
        Ok(DeviceRoute::Prove)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(id, &whois, || later), Ok(()));
    assert_eq!(whois.calls.get(), 0);
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, later),
        Ok(())
    );
}

#[test]
fn desktop_route_allowlist_exact_and_rejects_other_paths() {
    let rejected = [
        // trailing slash / query string / fragment
        ("GET", "/v1/device/invitation/"),
        ("GET", "/v1/device/invitation?x=1"),
        ("GET", "/v1/device/invitation?"),
        ("GET", "/v1/device/invitation#frag"),
        ("POST", "/v1/device/pair/"),
        ("POST", "/v1/device/pair?invite=1"),
        ("POST", "/v1/device/challenge?x=1"),
        ("POST", "/v1/device/prove?x=1"),
        // method mismatches
        ("POST", "/v1/device/invitation"),
        ("GET", "/v1/device/pair"),
        ("GET", "/v1/device/challenge"),
        ("GET", "/v1/device/prove"),
        ("PUT", "/v1/device/pair"),
        ("DELETE", "/v1/device/prove"),
        ("get", "/v1/device/invitation"),
        ("Post", "/v1/device/pair"),
        // encoding and path normalization tricks
        ("GET", "/v1/device/%69nvitation"),
        ("POST", "/v1/device/%70air"),
        ("POST", "/v1/device/pa%69r"),
        ("POST", "/v1/device/pair%2f"),
        ("POST", "/v1/device/pair%20"),
        ("POST", "/v1/device//pair"),
        ("POST", "/v1/device/./pair"),
        ("POST", "/v1/device/../device/pair"),
        ("POST", "//v1/device/pair"),
        ("POST", "/v1/device/pair/.."),
        ("POST", "/v1//device/pair"),
        // missing slash / absolute URL / case differences
        ("POST", "v1/device/pair"),
        ("POST", "https://host/v1/device/pair"),
        ("POST", "http://host/v1/device/pair?x=1"),
        ("POST", "/v1/device/PAIR"),
        ("POST", "/V1/device/pair"),
        // other endpoints: admin, pairing management, approvals, internal
        ("GET", "/v1/devices"),
        ("POST", "/v1/pairings"),
        ("POST", "/v1/pairings/inv-1/decision"),
        ("POST", "/v1/pairings/inv-1/cancel"),
        ("POST", "/v1/devices/desktop/revoke"),
        ("POST", "/v1/approvals/appr-1/decision"),
        ("GET", "/v1/approvals"),
        ("GET", "/v1/internal/devices"),
        ("POST", "/v1/internal/anything"),
        ("GET", "/v1/events"),
        ("GET", "/v1/commands"),
        ("POST", "/v1/auth/decide"),
        // empty / unrelated
        ("", ""),
        ("GET", "/"),
        ("POST", "/v1/device"),
        ("POST", "/v1/device/pair/extra"),
    ];

    let addr = v4(49000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 30_000;
    let id = verified_desktop(&mut gate, addr, now);

    for (method, path) in rejected {
        assert_eq!(
            gate.handle_request(id, method, path, &RequestMeta::empty(), now),
            Err(DesktopError::RouteRejected),
            "expected rejection for {method} {path}"
        );
    }

    // Rejections do not disturb the verified state: exact endpoints still work.
    for (method, path, route) in VALID_ROUTES {
        assert_eq!(
            gate.handle_request(id, method, path, &RequestMeta::empty(), now),
            Ok(route)
        );
    }
    // No generic forwarding and no admin/approval passthrough: the allow-list itself
    // rejects them without needing any token or business permission check.
    assert_eq!(
        gate.handle_request(id, "GET", "/v1/devices", &RequestMeta::empty(), now),
        Err(DesktopError::RouteRejected)
    );
}

#[test]
fn desktop_device_route_function_is_exact() {
    for (method, path, route) in VALID_ROUTES {
        assert_eq!(device_route(method, path), Ok(route));
    }
    assert_eq!(
        device_route("GET", "/v1/device/invitation?debug=1"),
        Err(DesktopError::RouteRejected)
    );
    assert_eq!(
        device_route("POST", "/v1/device/pair/"),
        Err(DesktopError::RouteRejected)
    );
    assert_eq!(
        device_route("GET", "/v1/device/pair"),
        Err(DesktopError::RouteRejected)
    );
    assert_eq!(
        device_route("POST", "/v1/pairings/1/decision"),
        Err(DesktopError::RouteRejected)
    );
    assert_eq!(
        device_route("POST", "/v1/approvals/1/decision"),
        Err(DesktopError::RouteRejected)
    );
}

#[test]
fn desktop_request_meta_is_never_trusted() {
    let headers: [(&str, &str); 9] = [
        ("x-forwarded-for", "100.64.10.7"),
        ("x-forwarded-host", "peer-node-01.tailnet.ts.net"),
        ("x-tailscale-identity", EXPECTED),
        ("x-identity", EXPECTED),
        ("x-peer-identity", EXPECTED),
        ("x-handshake", "complete"),
        ("x-tls-early-data", "0"),
        ("x-display-name", "peer-node-01.tailnet.ts.net"),
        ("x-device-name", "Peer Node 01"),
    ];
    let body = format!(
        r#"{{"identity":"{EXPECTED}","verified":true,"handshake":"complete","fingerprint":"{}","code":"12345678"}}"#,
        "ab".repeat(32)
    )
    .into_bytes();

    // Case 1: pending connection; request metadata claiming success does not verify it.
    let addr = v4(50000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 40_000;
    let id = gate.open(addr, now);
    let meta = RequestMeta {
        headers: &headers,
        body: &body,
    };
    for (method, path, _) in VALID_ROUTES {
        assert_eq!(
            gate.handle_request(id, method, path, &meta, now),
            Err(DesktopError::Pending)
        );
    }
    // Metadata never drives a WhoIs lookup either.
    assert_eq!(
        gate.handle_request(id, "GET", "/v1/device/invitation", &meta, now),
        Err(DesktopError::Pending)
    );

    // Case 2: metadata claiming the expected identity cannot rescue a mismatched WhoIs.
    let wrong = FakeWhoIs::new(WhoIsReply::Identity(
        "other-node.tailnet.ts.net".to_string(),
    ));
    assert_eq!(
        gate.check_whois(id, &wrong, || now),
        Err(DesktopError::IdentityMismatch)
    );
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Err(DesktopError::IdentityMismatch)
    );
    assert_eq!(
        gate.handle_request(id, "GET", "/v1/device/invitation", &meta, now),
        Err(DesktopError::IdentityMismatch)
    );

    // Case 3: metadata claiming a complete handshake cannot rescue a failed transport report.
    let addr2 = v4(50001);
    let mut gate2 = DesktopGate::new(EXPECTED);
    let id2 = gate2.open(addr2, now);
    assert_eq!(
        gate2.deliver_handshake(id2, HandshakeOutcome::Failed, now),
        Err(DesktopError::HandshakeFailed)
    );
    assert_eq!(
        gate2.handle_request(id2, "POST", "/v1/device/pair", &meta, now),
        Err(DesktopError::HandshakeFailed)
    );

    // Case 4: a verified connection still routes on the raw method+path only; forwarding
    // headers and body claims cannot widen the allow-list.
    let addr3 = v4(50002);
    let id3 = verified_desktop(&mut gate2, addr3, now);
    assert_eq!(
        gate2.handle_request(id3, "GET", "/v1/devices", &meta, now),
        Err(DesktopError::RouteRejected)
    );
    assert_eq!(
        gate2.handle_request(id3, "GET", "/v1/device/invitation", &meta, now),
        Ok(DeviceRoute::Invitation)
    );

    // Metadata is not needed to verify either: the real adapter result is.
    let addr4 = v4(50003);
    let id4 = gate2.open(addr4, now);
    assert_eq!(
        gate2.handle_request(
            id4,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::Pending)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(gate2.check_whois(id4, &whois, || now), Ok(()));
    assert_eq!(
        gate2.deliver_handshake(id4, HandshakeOutcome::Complete, now),
        Ok(())
    );
    assert_eq!(
        gate2.handle_request(id4, "GET", "/v1/device/invitation", &meta, now),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_close_blocks_all_later_calls() {
    // Close while verifying.
    let addr = v4(51000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 50_000;
    let id = gate.open(addr, now);
    assert_eq!(gate.close(id), Ok(()));
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::Closed)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &whois, || now),
        Err(DesktopError::Closed)
    );
    assert_eq!(whois.calls.get(), 0);
    assert_eq!(
        gate.deliver_whois(id, WhoIsReply::Identity(EXPECTED.to_string()), now),
        Err(DesktopError::Closed)
    );
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Err(DesktopError::Closed)
    );
    // Closed state survives past the original deadline as Closed, not Timeout.
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now + VERIFY_TIMEOUT_MS * 10
        ),
        Err(DesktopError::Closed)
    );

    // Close after verification.
    let addr2 = v4(51001);
    let mut gate2 = DesktopGate::new(EXPECTED);
    let id2 = verified_desktop(&mut gate2, addr2, now);
    assert_eq!(gate2.close(id2), Ok(()));
    for (method, path, _) in VALID_ROUTES {
        assert_eq!(
            gate2.handle_request(id2, method, path, &RequestMeta::empty(), now),
            Err(DesktopError::Closed)
        );
    }
    assert_eq!(
        gate2.deliver_handshake(id2, HandshakeOutcome::Complete, now),
        Err(DesktopError::Closed)
    );
}

#[test]
fn desktop_revoke_and_revoke_all() {
    let addr = v4(52000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 60_000;
    let id = verified_desktop(&mut gate, addr, now);
    assert_eq!(gate.revoke(id), Ok(()));
    assert_eq!(
        gate.handle_request(
            id,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::Revoked)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &whois, || now),
        Err(DesktopError::Revoked)
    );
    assert_eq!(whois.calls.get(), 0);
    assert_eq!(
        gate.deliver_handshake(id, HandshakeOutcome::Complete, now),
        Err(DesktopError::Revoked)
    );
    assert_eq!(gate.close(id), Err(DesktopError::Revoked));

    // revoke_all invalidates every live generation.
    let mut gate2 = DesktopGate::new(EXPECTED);
    let a = verified_desktop(&mut gate2, v4(52001), now);
    let b = gate2.open(v4(52002), now);
    gate2.revoke_all();
    assert_eq!(
        gate2.handle_request(
            a,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::Revoked)
    );
    assert_eq!(
        gate2.deliver_handshake(b, HandshakeOutcome::Complete, now),
        Err(DesktopError::Revoked)
    );
    // A brand new connection after revoke_all still has to verify from scratch.
    let c = gate2.open(v4(52003), now);
    assert_eq!(
        gate2.handle_request(
            c,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Err(DesktopError::Pending)
    );
    let whois2 = FakeWhoIs::matching();
    assert_eq!(gate2.check_whois(c, &whois2, || now), Ok(()));
    assert_eq!(
        gate2.deliver_handshake(c, HandshakeOutcome::Complete, now),
        Ok(())
    );
    assert_eq!(
        gate2.handle_request(
            c,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now
        ),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_reconnect_same_address_gets_new_generation_and_fresh_deadline() {
    let addr = v4(53000);
    let mut gate = DesktopGate::new(EXPECTED);
    let start = 70_000;
    let first = verified_desktop(&mut gate, addr, start);
    let before_deadline = start + VERIFY_TIMEOUT_MS - 1;
    assert_eq!(
        gate.handle_request(
            first,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            before_deadline
        ),
        Ok(DeviceRoute::Invitation)
    );

    // Reconnect to the same address late in the first deadline window.
    let reconnect_at = start + VERIFY_TIMEOUT_MS - 1;
    let second = gate.open(addr, reconnect_at);
    assert_ne!(first.generation(), second.generation());
    assert_eq!(second.generation(), first.generation() + 1);
    assert_eq!(gate.addr(second), Some(addr));

    // Old generation is immediately stale; new one is default deny.
    assert_eq!(
        gate.handle_request(
            first,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            reconnect_at
        ),
        Err(DesktopError::Stale)
    );
    assert_eq!(
        gate.handle_request(
            second,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            reconnect_at
        ),
        Err(DesktopError::Pending)
    );

    // The new deadline is measured from reconnect time, not from the old connection.
    let past_old_deadline = start + VERIFY_TIMEOUT_MS + 100;
    assert_eq!(
        gate.handle_request(
            second,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            past_old_deadline
        ),
        Err(DesktopError::Pending)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(second, &whois, || past_old_deadline),
        Ok(())
    );
    assert_eq!(*whois.seen.borrow(), vec![addr]);
    assert_eq!(
        gate.deliver_handshake(second, HandshakeOutcome::Complete, past_old_deadline),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            second,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            past_old_deadline
        ),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_superseded_generation_late_results_are_stale_and_cannot_touch_new() {
    let addr = v4(54000);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 80_000;
    let old = gate.open(addr, now);
    let new = gate.open(addr, now + 10);
    assert_ne!(old.generation(), new.generation());

    // Late WhoIs/handshake results addressed to the old generation are rejected as Stale
    // and must not promote the new generation.
    let late_whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(old, &late_whois, || now + 20),
        Err(DesktopError::Stale)
    );
    assert_eq!(late_whois.calls.get(), 0);
    assert_eq!(
        gate.deliver_whois(old, WhoIsReply::Identity(EXPECTED.to_string()), now + 20),
        Err(DesktopError::Stale)
    );
    assert_eq!(
        gate.deliver_handshake(old, HandshakeOutcome::Complete, now + 20),
        Err(DesktopError::Stale)
    );
    assert_eq!(gate.close(old), Err(DesktopError::Stale));
    assert_eq!(gate.revoke(old), Err(DesktopError::Stale));

    assert_eq!(
        gate.handle_request(
            new,
            "POST",
            "/v1/device/pair",
            &RequestMeta::empty(),
            now + 20
        ),
        Err(DesktopError::Pending)
    );
    // The new generation verifies only with its own fresh results.
    let fresh = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(new, &fresh, || now + 20), Ok(()));
    assert_eq!(
        gate.deliver_handshake(new, HandshakeOutcome::Complete, now + 20),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            new,
            "POST",
            "/v1/device/pair",
            &RequestMeta::empty(),
            now + 20
        ),
        Ok(DeviceRoute::Pair)
    );
}

#[test]
fn desktop_early_data_on_old_generation_cannot_reject_new_generation() {
    let addr = v4(54001);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 81_000;
    let old = gate.open(addr, now);
    let new = gate.open(addr, now + 1);
    assert_eq!(
        gate.deliver_handshake(old, HandshakeOutcome::EarlyData, now + 2),
        Err(DesktopError::Stale)
    );
    let whois = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(new, &whois, || now + 2), Ok(()));
    assert_eq!(
        gate.deliver_handshake(new, HandshakeOutcome::Complete, now + 2),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            new,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now + 2
        ),
        Ok(DeviceRoute::Invitation)
    );
}

#[test]
fn desktop_interleaved_connections_are_isolated() {
    let addr_a = v4(55001);
    let addr_b = v4_b(55002);
    let mut gate = DesktopGate::new(EXPECTED);
    let now = 90_000;

    let a = gate.open(addr_a, now);
    let b = gate.open(addr_b, now + 1);
    assert_ne!(a.generation(), b.generation());

    // Verify A only.
    let whois_a = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(a, &whois_a, || now + 2), Ok(()));
    assert_eq!(*whois_a.seen.borrow(), vec![addr_a]);
    assert_eq!(
        gate.deliver_handshake(a, HandshakeOutcome::Complete, now + 2),
        Ok(())
    );

    // B is still default deny; its WhoIs lookup must use B's address.
    assert_eq!(
        gate.handle_request(
            b,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now + 2
        ),
        Err(DesktopError::Pending)
    );
    let whois_b = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(b, &whois_b, || now + 3), Ok(()));
    assert_eq!(*whois_b.seen.borrow(), vec![addr_b]);

    // Closing B does not affect A.
    assert_eq!(gate.close(b), Ok(()));
    assert_eq!(
        gate.handle_request(
            a,
            "POST",
            "/v1/device/challenge",
            &RequestMeta::empty(),
            now + 4
        ),
        Ok(DeviceRoute::Challenge)
    );
    assert_eq!(
        gate.deliver_handshake(b, HandshakeOutcome::Failed, now + 4),
        Err(DesktopError::Closed)
    );

    // Interleaved fresh connections: C verifies while D is rejected; neither leaks.
    let c = gate.open(v4(55003), now + 5);
    let d = gate.open(v4(55004), now + 5);
    assert_eq!(
        gate.deliver_handshake(d, HandshakeOutcome::Complete, now + 6),
        Ok(())
    );
    let whois_c = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(c, &whois_c, || now + 6), Ok(()));
    assert_eq!(
        gate.deliver_handshake(c, HandshakeOutcome::Complete, now + 6),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            c,
            "POST",
            "/v1/device/prove",
            &RequestMeta::empty(),
            now + 7
        ),
        Ok(DeviceRoute::Prove)
    );
    // D still needs WhoIs; revoking A leaves C and D untouched.
    assert_eq!(
        gate.handle_request(
            d,
            "POST",
            "/v1/device/prove",
            &RequestMeta::empty(),
            now + 7
        ),
        Err(DesktopError::Pending)
    );
    assert_eq!(gate.revoke(a), Ok(()));
    assert_eq!(
        gate.handle_request(
            a,
            "GET",
            "/v1/device/invitation",
            &RequestMeta::empty(),
            now + 8
        ),
        Err(DesktopError::Revoked)
    );
    assert_eq!(
        gate.handle_request(
            c,
            "POST",
            "/v1/device/prove",
            &RequestMeta::empty(),
            now + 8
        ),
        Ok(DeviceRoute::Prove)
    );
    let whois_d = FakeWhoIs::matching();
    assert_eq!(gate.check_whois(d, &whois_d, || now + 8), Ok(()));
    assert_eq!(*whois_d.seen.borrow(), vec![v4(55004)]);
    assert_eq!(
        gate.deliver_handshake(d, HandshakeOutcome::Complete, now + 8),
        Ok(())
    );
    assert_eq!(
        gate.handle_request(
            d,
            "POST",
            "/v1/device/prove",
            &RequestMeta::empty(),
            now + 8
        ),
        Ok(DeviceRoute::Prove)
    );
}

#[test]
fn desktop_fixed_errors_carry_no_context() {
    // Unit-only error enum: no payload fields where identity, address or request data could leak.
    let err = DesktopError::IdentityMismatch;
    assert_eq!(
        std::mem::size_of::<DesktopError>(),
        std::mem::size_of::<u8>()
    );
    assert_eq!(format!("{err:?}"), "IdentityMismatch");
    assert!(!format!("{err:?}").contains(EXPECTED));

    let mut gate = DesktopGate::new(EXPECTED);
    let id = gate.open(v4(56000), 100_000);
    let reply = gate.deliver_whois(
        id,
        WhoIsReply::Identity("secret-node-name".to_string()),
        100_000,
    );
    assert_eq!(reply, Err(DesktopError::IdentityMismatch));
    assert_eq!(format!("{:?}", reply.unwrap_err()), "IdentityMismatch");
}

// ---------------------------------------------------------------------------
// Phone side
// ---------------------------------------------------------------------------

#[test]
fn phone_unbound_blocks_attest_and_send_without_calling_closure() {
    let addr = v4(60000);
    let mut gate = PhoneGate::new();
    let now = 10_000;
    let id = gate.open(addr, now);
    assert_eq!(id.generation(), 1);

    // Default closed before attestation.
    let sends = Cell::new(0);
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 0);

    // First pairing not completed: even a matching-looking fingerprint is rejected.
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Unbound)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::Unbound)
    );
    assert_eq!(sends.get(), 0);
    // Terminal for this generation: even setting a binding later does not revive it.
    gate.set_binding(Binding::Bound(fp(1)));
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Unbound)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::Unbound)
    );
    assert_eq!(sends.get(), 0);

    // A new connection is needed, and it starts pending until attested.
    let fresh = gate.open(addr, now + 1);
    assert_eq!(
        gate.send_short_code(fresh, now + 1, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 0);
    assert_eq!(
        gate.attest_handshake(fresh, ChannelReport::Verified(fp(1)), now + 1),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(fresh, now + 1, counted_send(&sends, 7)),
        Ok(7)
    );
    assert_eq!(sends.get(), 1);
}

#[test]
fn phone_verified_matching_fingerprint_invokes_send_closure_once_per_call() {
    let addr = v4(60001);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 11_000;
    let id = gate.open(addr, now);

    let sends = Cell::new(0);
    // Not attested yet: default closed, closure untouched.
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, "short-code")),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 0);

    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now),
        Ok(())
    );
    // Re-attesting the same verified connection still matches the binding.
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now + 1),
        Ok(())
    );

    assert_eq!(
        gate.send_short_code(id, now + 1, counted_send(&sends, "short-code")),
        Ok("short-code")
    );
    assert_eq!(sends.get(), 1);
    assert_eq!(
        gate.send_short_code(id, now + 2, counted_send(&sends, "short-code")),
        Ok("short-code")
    );
    assert_eq!(sends.get(), 2);
}

#[test]
fn phone_fingerprint_mismatch_is_terminal_and_never_sends() {
    let addr = v4(60002);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 12_000;
    let id = gate.open(addr, now);
    let sends = Cell::new(0);

    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(2)), now),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(sends.get(), 0);
    // Later correct-looking reports cannot recover this generation.
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now + 1),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(
        gate.send_short_code(id, now + 1, counted_send(&sends, ())),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(sends.get(), 0);

    // A new connection with the matching fingerprint can proceed.
    let fresh = gate.open(addr, now + 2);
    assert_eq!(
        gate.attest_handshake(fresh, ChannelReport::Verified(fp(1)), now + 2),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(fresh, now + 2, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);
}

#[test]
fn phone_one_byte_difference_is_rejected() {
    let mut other = fp(1);
    other[31] ^= 0x01;
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 12_500;
    let id = gate.open(v4(60003), now);
    let sends = Cell::new(0);
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(other), now),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(sends.get(), 0);
}

#[test]
fn phone_handshake_failure_blocks_and_never_sends() {
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 13_000;
    let id = gate.open(v4(60004), now);
    let sends = Cell::new(0);

    assert_eq!(
        gate.attest_handshake(id, ChannelReport::HandshakeFailed, now),
        Err(PhoneError::HandshakeFailed)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::HandshakeFailed)
    );
    assert_eq!(sends.get(), 0);
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now + 1),
        Err(PhoneError::HandshakeFailed)
    );
    assert_eq!(
        gate.send_short_code(id, now + 1, counted_send(&sends, ())),
        Err(PhoneError::HandshakeFailed)
    );
    assert_eq!(sends.get(), 0);
}

#[test]
fn phone_changed_binding_is_blocked_before_and_after_attest() {
    let now = 14_000;
    let sends = Cell::new(0);

    // Device swap detected locally before the connection is attested.
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Changed {
        previous: fp(1),
        next: fp(2),
    });
    let id = gate.open(v4(60005), now);
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(2)), now),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(sends.get(), 0);

    // Even the old fingerprint is rejected while the binding is Changed.
    let mut gate2 = PhoneGate::new();
    gate2.set_binding(Binding::Changed {
        previous: fp(1),
        next: fp(2),
    });
    let id2 = gate2.open(v4(60006), now);
    assert_eq!(
        gate2.attest_handshake(id2, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(
        gate2.send_short_code(id2, now, counted_send(&sends, ())),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(sends.get(), 0);
}

#[test]
fn phone_binding_update_after_verification_blocks_send() {
    let addr = v4(60007);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 15_000;
    let id = verified_phone(&mut gate, addr, now);
    let sends = Cell::new(0);

    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);

    // Local binding now points at a different (new) computer: old verified connection is dead.
    gate.set_binding(Binding::Bound(fp(2)));
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(sends.get(), 1);
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(2)), now),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::DeviceChanged)
    );
    assert_eq!(sends.get(), 1);

    // A fresh connection must attest against the new binding.
    let fresh = gate.open(addr, now + 1);
    assert_eq!(
        gate.attest_handshake(fresh, ChannelReport::Verified(fp(1)), now + 1),
        Err(PhoneError::FingerprintMismatch)
    );
    let fresh2 = gate.open(addr, now + 2);
    assert_eq!(
        gate.attest_handshake(fresh2, ChannelReport::Verified(fp(2)), now + 2),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(fresh2, now + 2, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 2);

    // Binding cleared (forgotten / first pairing again): send is blocked.
    let mut gate3 = PhoneGate::new();
    gate3.set_binding(Binding::Bound(fp(1)));
    let id3 = verified_phone(&mut gate3, v4(60008), now);
    assert_eq!(
        gate3.send_short_code(id3, now, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 3);
    gate3.set_binding(Binding::Unbound);
    assert_eq!(
        gate3.send_short_code(id3, now, counted_send(&sends, ())),
        Err(PhoneError::Unbound)
    );
    assert_eq!(sends.get(), 3);
    assert_eq!(
        gate3.attest_handshake(id3, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Unbound)
    );
}

#[test]
fn phone_pending_times_out_but_verified_survives_deadline() {
    // Pending connection times out at the deadline, closure never called.
    let addr = v4(61000);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let start = 20_000;
    let id = gate.open(addr, start);
    let sends = Cell::new(0);
    assert_eq!(
        gate.send_short_code(id, start + VERIFY_TIMEOUT_MS - 1, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(
        gate.attest_handshake(
            id,
            ChannelReport::Verified(fp(1)),
            start + VERIFY_TIMEOUT_MS
        ),
        Err(PhoneError::Timeout)
    );
    assert_eq!(
        gate.send_short_code(id, start + VERIFY_TIMEOUT_MS, counted_send(&sends, ())),
        Err(PhoneError::Timeout)
    );
    assert_eq!(sends.get(), 0);
    // Late attestation after timeout stays Timeout.
    assert_eq!(
        gate.attest_handshake(
            id,
            ChannelReport::Verified(fp(1)),
            start + VERIFY_TIMEOUT_MS + 1
        ),
        Err(PhoneError::Timeout)
    );
    assert_eq!(
        gate.send_short_code(id, start + VERIFY_TIMEOUT_MS + 1, counted_send(&sends, ())),
        Err(PhoneError::Timeout)
    );
    assert_eq!(sends.get(), 0);

    // A verified connection is not expired by the verification deadline.
    let id2 = gate.open(addr, start + VERIFY_TIMEOUT_MS + 2);
    assert_eq!(
        gate.attest_handshake(
            id2,
            ChannelReport::Verified(fp(1)),
            start + VERIFY_TIMEOUT_MS + 2
        ),
        Ok(())
    );
    let long_after = start + VERIFY_TIMEOUT_MS * 100;
    assert_eq!(
        gate.send_short_code(id2, long_after, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);
    assert_eq!(
        gate.attest_handshake(id2, ChannelReport::Verified(fp(1)), long_after),
        Ok(())
    );
}

#[test]
fn phone_close_blocks_later_send_and_attest() {
    let addr = v4(62000);
    let now = 30_000;
    let sends = Cell::new(0);

    // Close pending connection.
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let pending = gate.open(addr, now);
    assert_eq!(gate.close(pending), Ok(()));
    assert_eq!(
        gate.send_short_code(pending, now, counted_send(&sends, ())),
        Err(PhoneError::Closed)
    );
    assert_eq!(
        gate.attest_handshake(pending, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Closed)
    );
    assert_eq!(sends.get(), 0);
    assert_eq!(
        gate.send_short_code(
            pending,
            now + VERIFY_TIMEOUT_MS * 10,
            counted_send(&sends, ())
        ),
        Err(PhoneError::Closed)
    );

    // Close verified connection.
    let verified = verified_phone(&mut gate, v4(62001), now);
    assert_eq!(gate.close(verified), Ok(()));
    assert_eq!(
        gate.send_short_code(verified, now, counted_send(&sends, ())),
        Err(PhoneError::Closed)
    );
    assert_eq!(
        gate.attest_handshake(verified, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Closed)
    );
    assert_eq!(sends.get(), 0);
}

#[test]
fn phone_revoke_and_revoke_all() {
    let now = 31_000;
    let sends = Cell::new(0);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));

    let id = verified_phone(&mut gate, v4(63000), now);
    assert_eq!(gate.revoke(id), Ok(()));
    assert_eq!(
        gate.send_short_code(id, now, counted_send(&sends, ())),
        Err(PhoneError::Revoked)
    );
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Revoked)
    );
    assert_eq!(gate.close(id), Err(PhoneError::Revoked));
    assert_eq!(sends.get(), 0);

    let mut gate2 = PhoneGate::new();
    gate2.set_binding(Binding::Bound(fp(1)));
    let a = verified_phone(&mut gate2, v4(63001), now);
    let b = gate2.open(v4(63002), now);
    gate2.revoke_all();
    assert_eq!(
        gate2.send_short_code(a, now, counted_send(&sends, ())),
        Err(PhoneError::Revoked)
    );
    assert_eq!(
        gate2.attest_handshake(b, ChannelReport::Verified(fp(1)), now),
        Err(PhoneError::Revoked)
    );
    assert_eq!(sends.get(), 0);

    // A brand new connection after revoke_all starts fresh and must be attested again.
    let c = gate2.open(v4(63003), now);
    assert_eq!(
        gate2.send_short_code(c, now, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(
        gate2.attest_handshake(c, ChannelReport::Verified(fp(1)), now),
        Ok(())
    );
    assert_eq!(
        gate2.send_short_code(c, now, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);
}

#[test]
fn phone_reconnect_same_address_requires_fresh_attestation() {
    let addr = v4(64000);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 40_000;
    let sends = Cell::new(0);

    let first = verified_phone(&mut gate, addr, now);
    assert_eq!(
        gate.send_short_code(first, now, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);

    // Reconnect even to the exact same address: brand new generation, default closed.
    let second = gate.open(addr, now + 1);
    assert_ne!(first.generation(), second.generation());
    assert_eq!(second.generation(), first.generation() + 1);
    assert_eq!(
        gate.send_short_code(first, now + 1, counted_send(&sends, ())),
        Err(PhoneError::Stale)
    );
    assert_eq!(
        gate.send_short_code(second, now + 1, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 1);

    // Late attestation for the old generation is Stale and does not verify the new one.
    assert_eq!(
        gate.attest_handshake(first, ChannelReport::Verified(fp(1)), now + 2),
        Err(PhoneError::Stale)
    );
    assert_eq!(
        gate.send_short_code(second, now + 2, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 1);

    // New generation verifies on its own and can send.
    assert_eq!(
        gate.attest_handshake(second, ChannelReport::Verified(fp(1)), now + 3),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(second, now + 3, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 2);
    // Old generation stays stale.
    assert_eq!(
        gate.send_short_code(first, now + 3, counted_send(&sends, ())),
        Err(PhoneError::Stale)
    );
    assert_eq!(sends.get(), 2);
}

#[test]
fn phone_interleaved_connections_are_isolated() {
    let addr_a = v4(65001);
    let addr_b = v4_b(65002);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 50_000;
    let sends = Cell::new(0);

    let a = verified_phone(&mut gate, addr_a, now);
    let b = gate.open(addr_b, now + 1);

    // A verified, B pending: B's send is blocked and does not call the closure.
    assert_eq!(
        gate.send_short_code(b, now + 2, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(sends.get(), 0);
    assert_eq!(
        gate.send_short_code(a, now + 2, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);

    // Closing B does not affect A.
    assert_eq!(gate.close(b), Ok(()));
    assert_eq!(
        gate.send_short_code(a, now + 3, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 2);

    // Revoking A immediately blocks it; opening a fresh connection at the same address
    // afterwards supersedes that old generation, which becomes Stale.
    assert_eq!(gate.revoke(a), Ok(()));
    assert_eq!(
        gate.send_short_code(a, now + 3, counted_send(&sends, ())),
        Err(PhoneError::Revoked)
    );
    let c = gate.open(addr_a, now + 4);
    assert_eq!(
        gate.send_short_code(a, now + 4, counted_send(&sends, ())),
        Err(PhoneError::Stale)
    );
    assert_eq!(sends.get(), 2);
    assert_eq!(
        gate.send_short_code(c, now + 4, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    assert_eq!(
        gate.attest_handshake(c, ChannelReport::HandshakeFailed, now + 5),
        Err(PhoneError::HandshakeFailed)
    );
    let d = gate.open(addr_b, now + 5);
    assert_eq!(
        gate.attest_handshake(d, ChannelReport::Verified(fp(1)), now + 5),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(d, now + 5, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 3);
    assert_eq!(
        gate.send_short_code(c, now + 6, counted_send(&sends, ())),
        Err(PhoneError::HandshakeFailed)
    );
    assert_eq!(sends.get(), 3);
}

#[test]
fn phone_old_generation_late_attest_cannot_affect_new_generation_even_with_early_failure() {
    let addr = v4(30000);
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 60_000;
    let sends = Cell::new(0);

    let old = gate.open(addr, now);
    let new = gate.open(addr, now + 1);
    // Late failure result for old generation does not reject the new one.
    assert_eq!(
        gate.attest_handshake(old, ChannelReport::HandshakeFailed, now + 2),
        Err(PhoneError::Stale)
    );
    assert_eq!(
        gate.attest_handshake(old, ChannelReport::Verified(fp(0xfe)), now + 2),
        Err(PhoneError::Stale)
    );
    assert_eq!(
        gate.send_short_code(new, now + 2, counted_send(&sends, ())),
        Err(PhoneError::Pending)
    );
    // New generation still verifies cleanly.
    assert_eq!(
        gate.attest_handshake(new, ChannelReport::Verified(fp(1)), now + 3),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(new, now + 3, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);
    assert_eq!(
        gate.send_short_code(old, now + 3, counted_send(&sends, ())),
        Err(PhoneError::Stale)
    );
    assert_eq!(sends.get(), 1);
}

#[test]
fn phone_has_no_self_claimed_verified_path() {
    // Only a ChannelReport from the simulated encrypted connection can verify. There is no
    // API accepting a "claimed verified" flag from the phone; the only success value is
    // Verified(fingerprint) whose fingerprint must equal the locally bound one.
    let mut gate = PhoneGate::new();
    gate.set_binding(Binding::Bound(fp(1)));
    let now = 70_000;
    let id = gate.open(v4(30001), now);
    let sends = Cell::new(0);

    // Repeating pending send attempts never flips state.
    for offset in 0..5 {
        assert_eq!(
            gate.send_short_code(id, now + offset, counted_send(&sends, ())),
            Err(PhoneError::Pending)
        );
    }
    assert_eq!(sends.get(), 0);

    // Wrong report values are rejected and terminal; the correct report still works only
    // on a fresh connection.
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(0xaa)), now),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(
        gate.attest_handshake(id, ChannelReport::Verified(fp(1)), now + 1),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(
        gate.send_short_code(id, now + 1, counted_send(&sends, ())),
        Err(PhoneError::FingerprintMismatch)
    );
    assert_eq!(sends.get(), 0);

    // Only the attested, matching connection invokes the closure.
    let ok = gate.open(v4(30002), now + 2);
    assert_eq!(
        gate.attest_handshake(ok, ChannelReport::Verified(fp(1)), now + 2),
        Ok(())
    );
    assert_eq!(
        gate.send_short_code(ok, now + 2, counted_send(&sends, ())),
        Ok(())
    );
    assert_eq!(sends.get(), 1);
}

#[test]
fn phone_generation_ids_are_locally_allocated_and_monotonic() {
    let mut gate = PhoneGate::new();
    let a = gate.open(v4(31000), 1);
    let b = gate.open(v4(31001), 1);
    let c = gate.open(v4(31000), 2);
    assert_eq!(a.generation(), 1);
    assert_eq!(b.generation(), 2);
    assert_eq!(c.generation(), 3);

    let mut desktop = DesktopGate::new(EXPECTED);
    let da = desktop.open(v4(31002), 1);
    let db = desktop.open(v4(31003), 1);
    let dc = desktop.open(v4(31002), 2);
    assert_eq!(da.generation(), 1);
    assert_eq!(db.generation(), 2);
    assert_eq!(dc.generation(), 3);
    assert_eq!(desktop.addr(da), None);
    assert_eq!(desktop.addr(dc), Some(v4(31002)));

    // Unit-like enums are copyable fixed values.
    let binding = Binding::Bound(fp(1));
    assert_eq!(binding, Binding::Bound(fp(1)));
    assert_ne!(binding, Binding::Unbound);
    assert_eq!(HandshakeOutcome::EarlyData, HandshakeOutcome::EarlyData);
}

#[test]
fn phone_rebinding_cannot_revive_verified_or_pending_connections() {
    let sends = Cell::new(0);
    for changed in [Binding::Unbound, Binding::Bound(fp(2))] {
        let mut gate = PhoneGate::new();
        gate.set_binding(Binding::Bound(fp(1)));
        let a = verified_phone(&mut gate, v4(1), 0);
        let b = gate.open(v4(2), 0);
        gate.set_binding(changed);
        gate.set_binding(Binding::Bound(fp(1)));
        for id in [a, b] {
            assert!(
                gate.send_short_code(id, 1, counted_send(&sends, ()))
                    .is_err()
            );
            assert!(
                gate.attest_handshake(id, ChannelReport::Verified(fp(1)), 1)
                    .is_err()
            );
            assert!(
                gate.send_short_code(id, 1, counted_send(&sends, ()))
                    .is_err()
            );
        }
        assert_eq!(sends.get(), 0);
    }
}

#[test]
fn phone_new_negative_evidence_stops_sending() {
    for report in [
        ChannelReport::HandshakeFailed,
        ChannelReport::Verified(fp(2)),
    ] {
        let mut gate = PhoneGate::new();
        gate.set_binding(Binding::Bound(fp(1)));
        let id = verified_phone(&mut gate, v4(1), 0);
        let sends = Cell::new(0);
        assert!(gate.attest_handshake(id, report, 1).is_err());
        assert!(
            gate.attest_handshake(id, ChannelReport::Verified(fp(1)), 2)
                .is_err()
        );
        assert!(
            gate.send_short_code(id, 3, counted_send(&sends, ()))
                .is_err()
        );
        assert_eq!(sends.get(), 0);
    }
}

#[test]
fn desktop_new_negative_evidence_stops_routing() {
    for outcome in [HandshakeOutcome::EarlyData, HandshakeOutcome::Failed] {
        let mut gate = DesktopGate::new(EXPECTED);
        let id = verified_desktop(&mut gate, v4(1), 0);
        assert!(gate.deliver_handshake(id, outcome, 1).is_err());
        assert!(
            gate.deliver_handshake(id, HandshakeOutcome::Complete, 2)
                .is_err()
        );
        assert!(
            gate.handle_request(id, "POST", "/v1/device/pair", &RequestMeta::empty(), 3)
                .is_err()
        );
    }
}

#[test]
fn callbacks_from_a_replaced_gate_cannot_affect_a_fresh_generation_one() {
    let old_d = DesktopGate::new(EXPECTED).open(v4(1), 0);
    let old_p = PhoneGate::new().open(v4(1), 0);
    let mut d = DesktopGate::new(EXPECTED);
    let mut p = PhoneGate::new();
    p.set_binding(Binding::Bound(fp(1)));
    let fresh_d = verified_desktop(&mut d, v4(1), 1);
    let fresh_p = verified_phone(&mut p, v4(1), 1);
    assert_eq!(
        d.deliver_handshake(old_d, HandshakeOutcome::Failed, 2),
        Err(DesktopError::Stale)
    );
    assert_eq!(
        p.attest_handshake(old_p, ChannelReport::HandshakeFailed, 2),
        Err(PhoneError::Stale)
    );
    assert_eq!(
        p.send_short_code(old_p, 3, || panic!("stale send")),
        Err(PhoneError::Stale)
    );
    assert_eq!(p.send_short_code(fresh_p, 3, || ()), Ok(()));
    assert_eq!(
        d.handle_request(fresh_d, "POST", "/v1/device/pair", &RequestMeta::empty(), 3),
        Ok(DeviceRoute::Pair)
    );
}

#[test]
fn discarded_connections_stay_denied_while_active_peers_survive() {
    let mut d = DesktopGate::new(EXPECTED);
    let mut p = PhoneGate::new();
    p.set_binding(Binding::Bound(fp(1)));
    let live_d = verified_desktop(&mut d, v4(1), 0);
    let live_p = verified_phone(&mut p, v4(1), 0);
    let expired = d.open(v4(2), 0);
    let revoked = p.open(v4(2), 0);
    p.revoke(revoked).unwrap();
    let now = VERIFY_TIMEOUT_MS + 1;
    for port in 3..200 {
        let a = d.open(v4(port), now);
        let b = p.open(v4(port), now);
        d.close(a).unwrap();
        p.close(b).unwrap();
    }
    assert_eq!(d.addr(expired), None);
    assert_eq!(
        d.deliver_handshake(expired, HandshakeOutcome::Complete, now),
        Err(DesktopError::Stale)
    );
    assert_eq!(
        p.send_short_code(revoked, now, || panic!("revoked send")),
        Err(PhoneError::Stale)
    );
    assert_eq!(p.send_short_code(live_p, now, || ()), Ok(()));
    assert_eq!(
        d.handle_request(
            live_d,
            "POST",
            "/v1/device/pair",
            &RequestMeta::empty(),
            now
        ),
        Ok(DeviceRoute::Pair)
    );
}

#[test]
fn desktop_lookup_finishing_at_deadline_cannot_verify() {
    let mut gate = DesktopGate::new(EXPECTED);
    let id = gate.open(v4(1), 0);
    gate.deliver_handshake(id, HandshakeOutcome::Complete, 1)
        .unwrap();
    let now = Cell::new(VERIFY_TIMEOUT_MS - 1);
    let whois = FakeWhoIs::matching();
    assert_eq!(
        gate.check_whois(id, &whois, || now.replace(VERIFY_TIMEOUT_MS)),
        Err(DesktopError::Timeout)
    );
    assert_eq!(whois.calls.get(), 1);
    assert_eq!(
        gate.handle_request(
            id,
            "POST",
            "/v1/device/pair",
            &RequestMeta::empty(),
            VERIFY_TIMEOUT_MS + 1
        ),
        Err(DesktopError::Timeout)
    );
}

#[test]
fn desktop_identity_change_stops_routing() {
    for reply in [WhoIsReply::Failed, WhoIsReply::Identity("other".into())] {
        let mut gate = DesktopGate::new(EXPECTED);
        let id = verified_desktop(&mut gate, v4(1), 0);
        assert!(gate.deliver_whois(id, reply, 1).is_err());
        assert!(
            gate.handle_request(id, "POST", "/v1/device/pair", &RequestMeta::empty(), 2)
                .is_err()
        );
    }
}
