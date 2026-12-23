//! S15 trusted-transport gate (offline stage; not registered in the running service).
//!
//! Only the standard library is used and nothing here opens sockets, performs network or
//! identity lookups, logs context, or keeps short codes / keys. The module contains two
//! independent state machines:
//!
//! * [`DesktopGate`]: every connection gets its own locally allocated generation and starts
//!   in default-deny. Verification requires (a) a simulated Tailscale-WhoIs result for the
//!   original server-side `SocketAddr` matching the locally configured node identity and
//!   (b) a trusted transport report of a complete handshake on the same connection (TLS
//!   early data is never accepted). Once verified, only the raw method + path pairs of the
//!   four device endpoints match; everything else is rejected.
//! * [`PhoneGate`]: locally checked computer fingerprint versus the fingerprint attested by
//!   the current encrypted connection. Only a verified connection may call the injected
//!   short-code send closure; every rejection leaves the closure uncalled.
//!
//! Both sides use connection generations: timeout, disconnect, revocation or a new
//! connection immediately invalidates older state, and late verification results of an old
//! generation are rejected as `Stale` / `Closed` and can never restore or overwrite state.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};

// A callback retained across a gate replacement must not match generation 1
// of the replacement. This process-local namespace never goes on the wire.
fn gate_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .expect("gate id exhausted")
}

// Keep recent terminal errors for diagnostics, then return Stale instead.
const SWEEP_INTERVAL: u64 = 64;

/// Deadline, in milliseconds on the caller-provided (fake in tests) clock, for completing
/// connection verification on either side.
pub const VERIFY_TIMEOUT_MS: u64 = 5_000;

/// 32-byte public-key fingerprint.
pub type Fingerprint = [u8; 32];

// ---------------------------------------------------------------------------
// Desktop (computer) side
// ---------------------------------------------------------------------------

/// Locally allocated connection generation on the computer side.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DesktopConnectionId(u64, u64);

impl DesktopConnectionId {
    pub fn generation(self) -> u64 {
        self.0
    }
}

/// Fixed error enum for the computer side. No variant carries context, identity or request
/// data, so nothing sensitive can leak through error reporting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopError {
    /// Verification has not completed yet (default deny while verifying).
    Pending,
    /// Verification did not finish before the deadline.
    Timeout,
    /// Connection generation is no longer current (superseded or unknown).
    Stale,
    /// Connection was closed before this call.
    Closed,
    /// Connection (or all connections) was revoked.
    Revoked,
    /// Simulated WhoIs lookup failed.
    WhoIsFailed,
    /// Simulated WhoIs lookup timed out.
    WhoIsTimeout,
    /// WhoIs returned an empty identity.
    IdentityEmpty,
    /// WhoIs identity does not match the local policy's expected node identity.
    IdentityMismatch,
    /// Trusted transport reported a failed handshake.
    HandshakeFailed,
    /// Trusted transport reported TLS early data (0-RTT), which is always rejected.
    EarlyDataRejected,
    /// Raw method + path is not one of the four exact device endpoints.
    RouteRejected,
}

/// The only four device endpoints reachable after verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceRoute {
    Invitation,
    Pair,
    Challenge,
    Prove,
}

/// Trusted transport handshake outcome for one connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandshakeOutcome {
    Complete,
    Failed,
    EarlyData,
}

/// Result of the injected simulated Tailscale WhoIs query for the connection's SocketAddr.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WhoIsReply {
    Identity(String),
    Empty,
    Failed,
    Timeout,
}

/// Injected simulated Tailscale WhoIs query. The gate calls it with the server-side
/// `SocketAddr` stored for the connection; the adapter never receives request data.
pub trait WhoIsAdapter {
    fn lookup(&self, addr: SocketAddr) -> WhoIsReply;
}

/// Untrusted request metadata that is deliberately ignored during verification and routing.
/// It exists only so tests (and later the HTTP adapter) can carry headers/body without the
/// gate ever reading identity or handshake evidence from them.
#[derive(Debug, Clone, Copy)]
pub struct RequestMeta<'a> {
    pub headers: &'a [(&'a str, &'a str)],
    pub body: &'a [u8],
}

impl<'a> RequestMeta<'a> {
    pub const fn empty() -> Self {
        Self {
            headers: &[],
            body: &[],
        }
    }
}

/// Exact raw method + path allow-list. Query strings, percent-encoding, trailing slashes,
/// doubled slashes, dot segments, fragments, absolute URLs and method mismatches all fail
/// because the comparison is byte-exact against these four pairs.
pub fn device_route(method: &str, path: &str) -> Result<DeviceRoute, DesktopError> {
    match (method, path) {
        ("GET", "/v1/device/invitation") => Ok(DeviceRoute::Invitation),
        ("POST", "/v1/device/pair") => Ok(DeviceRoute::Pair),
        ("POST", "/v1/device/challenge") => Ok(DeviceRoute::Challenge),
        ("POST", "/v1/device/prove") => Ok(DeviceRoute::Prove),
        _ => Err(DesktopError::RouteRejected),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DesktopState {
    Verifying { whois_ok: bool, handshake_ok: bool },
    Verified,
    Rejected(DesktopError),
    Closed,
    Revoked,
}

struct DesktopConnection {
    addr: SocketAddr,
    deadline: u64,
    state: DesktopState,
}

/// Computer-side gate. Not wired into the service; tests construct it directly with a fake
/// clock and injected adapters.
pub struct DesktopGate {
    namespace: u64,
    expected_identity: String,
    next_generation: u64,
    connections: HashMap<DesktopConnectionId, DesktopConnection>,
    by_addr: HashMap<SocketAddr, DesktopConnectionId>,
}

impl DesktopGate {
    /// `expected_identity` is the node identity required by local policy (for example the
    /// paired peer's Tailscale node ID). It never comes from request data.
    pub fn new(expected_identity: impl Into<String>) -> Self {
        Self {
            namespace: gate_id(),
            expected_identity: expected_identity.into(),
            next_generation: 0,
            connections: HashMap::new(),
            by_addr: HashMap::new(),
        }
    }

    /// Accept a new connection with the server-obtained `addr`. Always allocates a fresh
    /// local generation and starts in default-deny `Verifying` state; a previous connection
    /// from the same address is superseded immediately, even if it was already verified.
    pub fn open(&mut self, addr: SocketAddr, now_ms: u64) -> DesktopConnectionId {
        self.next_generation = self
            .next_generation
            .checked_add(1)
            .expect("generation exhausted");
        let id = DesktopConnectionId(self.next_generation, self.namespace);
        if self.next_generation.is_multiple_of(SWEEP_INTERVAL) {
            self.connections.retain(|_, c| match c.state {
                DesktopState::Verified => true,
                DesktopState::Verifying { .. } => now_ms < c.deadline,
                _ => false,
            });
            self.by_addr
                .retain(|_, key| self.connections.contains_key(key));
        }
        if let Some(old) = self.by_addr.insert(addr, id) {
            self.connections.remove(&old);
        }
        self.connections.insert(
            id,
            DesktopConnection {
                addr,
                deadline: now_ms.saturating_add(VERIFY_TIMEOUT_MS),
                state: DesktopState::Verifying {
                    whois_ok: false,
                    handshake_ok: false,
                },
            },
        );
        id
    }

    /// Server-side SocketAddr recorded for a live generation (if it is still current).
    pub fn addr(&self, id: DesktopConnectionId) -> Option<SocketAddr> {
        self.connections.get(&id).map(|conn| conn.addr)
    }

    fn live<'a>(
        slot: Option<&'a mut DesktopConnection>,
        now_ms: u64,
    ) -> Result<&'a mut DesktopConnection, DesktopError> {
        let conn = slot.ok_or(DesktopError::Stale)?;
        match conn.state {
            DesktopState::Closed => return Err(DesktopError::Closed),
            DesktopState::Revoked => return Err(DesktopError::Revoked),
            DesktopState::Rejected(err) => return Err(err),
            DesktopState::Verifying { .. } if now_ms >= conn.deadline => {
                conn.state = DesktopState::Rejected(DesktopError::Timeout);
                return Err(DesktopError::Timeout);
            }
            _ => {}
        }
        Ok(conn)
    }

    fn reject(conn: &mut DesktopConnection, err: DesktopError) -> DesktopError {
        conn.state = DesktopState::Rejected(err);
        err
    }

    /// Run the injected WhoIs adapter with the SocketAddr stored by the server for this
    /// connection, then apply its reply. Only a still-verifying generation triggers the
    /// lookup; stale, closed, revoked or expired connections return their fixed error first.
    pub fn check_whois(
        &mut self,
        id: DesktopConnectionId,
        whois: &dyn WhoIsAdapter,
        now_ms: impl Fn() -> u64,
    ) -> Result<(), DesktopError> {
        let addr = {
            let conn = Self::live(self.connections.get_mut(&id), now_ms())?;
            match conn.state {
                DesktopState::Verifying { .. } => conn.addr,
                DesktopState::Verified => return Ok(()),
                _ => unreachable!("live() rejects non-verifying states"),
            }
        };
        let reply = whois.lookup(addr);
        // The lookup itself may have consumed the remaining verification budget.
        self.deliver_whois(id, reply, now_ms())
    }

    /// Deliver a (possibly late/asynchronous) WhoIs result for this connection generation.
    pub fn deliver_whois(
        &mut self,
        id: DesktopConnectionId,
        reply: WhoIsReply,
        now_ms: u64,
    ) -> Result<(), DesktopError> {
        let expected = self.expected_identity.as_str();
        let conn = Self::live(self.connections.get_mut(&id), now_ms)?;
        let handshake_ok = match conn.state {
            DesktopState::Verifying { handshake_ok, .. } => handshake_ok,
            DesktopState::Verified => true,
            _ => unreachable!("live() rejects other states"),
        };
        let identity = match reply {
            WhoIsReply::Identity(identity) => identity,
            WhoIsReply::Empty => return Err(Self::reject(conn, DesktopError::IdentityEmpty)),
            WhoIsReply::Failed => return Err(Self::reject(conn, DesktopError::WhoIsFailed)),
            WhoIsReply::Timeout => return Err(Self::reject(conn, DesktopError::WhoIsTimeout)),
        };
        if identity.trim().is_empty() {
            return Err(Self::reject(conn, DesktopError::IdentityEmpty));
        }
        if expected.is_empty() || identity != expected {
            return Err(Self::reject(conn, DesktopError::IdentityMismatch));
        }
        conn.state = if handshake_ok {
            DesktopState::Verified
        } else {
            DesktopState::Verifying {
                whois_ok: true,
                handshake_ok: false,
            }
        };
        Ok(())
    }

    /// Deliver the trusted local transport's handshake outcome for this connection. Only a
    /// complete handshake on the same generation counts; early data and failures are
    /// rejected terminally.
    pub fn deliver_handshake(
        &mut self,
        id: DesktopConnectionId,
        outcome: HandshakeOutcome,
        now_ms: u64,
    ) -> Result<(), DesktopError> {
        let conn = Self::live(self.connections.get_mut(&id), now_ms)?;
        let whois_ok = match conn.state {
            DesktopState::Verifying { whois_ok, .. } => whois_ok,
            DesktopState::Verified => true,
            _ => unreachable!("live() rejects other states"),
        };
        match outcome {
            HandshakeOutcome::EarlyData => Err(Self::reject(conn, DesktopError::EarlyDataRejected)),
            HandshakeOutcome::Failed => Err(Self::reject(conn, DesktopError::HandshakeFailed)),
            HandshakeOutcome::Complete => {
                conn.state = if whois_ok {
                    DesktopState::Verified
                } else {
                    DesktopState::Verifying {
                        whois_ok: false,
                        handshake_ok: true,
                    }
                };
                Ok(())
            }
        }
    }

    /// Disconnect: any later request, verification result or close on this generation is
    /// rejected and cannot affect a newer connection.
    pub fn close(&mut self, id: DesktopConnectionId) -> Result<(), DesktopError> {
        let addr = {
            let conn = self.connections.get_mut(&id).ok_or(DesktopError::Stale)?;
            match conn.state {
                DesktopState::Revoked => return Err(DesktopError::Revoked),
                _ => {
                    conn.state = DesktopState::Closed;
                    conn.addr
                }
            }
        };
        if self.by_addr.get(&addr) == Some(&id) {
            self.by_addr.remove(&addr);
        }
        Ok(())
    }

    /// Revoke this connection immediately (device revocation); the generation stays known
    /// only to return the fixed `Revoked` error.
    pub fn revoke(&mut self, id: DesktopConnectionId) -> Result<(), DesktopError> {
        let conn = self.connections.get_mut(&id).ok_or(DesktopError::Stale)?;
        conn.state = DesktopState::Revoked;
        Ok(())
    }

    /// Revoke every known connection (for example when the paired desktop identity changes).
    pub fn revoke_all(&mut self) {
        for conn in self.connections.values_mut() {
            conn.state = DesktopState::Revoked;
        }
        self.by_addr.clear();
    }

    /// Route one raw request. `meta` is untrusted and intentionally ignored: identity and
    /// handshake evidence come only from [`check_whois`](Self::check_whois),
    /// [`deliver_whois`](Self::deliver_whois) and
    /// [`deliver_handshake`](Self::deliver_handshake).
    pub fn handle_request(
        &mut self,
        id: DesktopConnectionId,
        method: &str,
        path: &str,
        _meta: &RequestMeta<'_>,
        now_ms: u64,
    ) -> Result<DeviceRoute, DesktopError> {
        let state = Self::live(self.connections.get_mut(&id), now_ms)?.state;
        match state {
            DesktopState::Verified => device_route(method, path),
            DesktopState::Verifying { .. } => Err(DesktopError::Pending),
            DesktopState::Rejected(err) => Err(err),
            DesktopState::Closed => Err(DesktopError::Closed),
            DesktopState::Revoked => Err(DesktopError::Revoked),
        }
    }
}

// ---------------------------------------------------------------------------
// Phone side
// ---------------------------------------------------------------------------

/// Locally allocated connection generation on the phone side.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PhoneConnectionId(u64, u64);

impl PhoneConnectionId {
    pub fn generation(self) -> u64 {
        self.0
    }
}

/// Local binding state of the phone's already-checked computer public-key fingerprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Binding {
    /// First pairing not completed yet.
    Unbound,
    /// The locally verified computer public-key fingerprint.
    Bound(Fingerprint),
    /// The locally recorded binding now points at a different computer; the old connection
    /// must not be trusted and the full first-binding flow is required again.
    Changed {
        previous: Fingerprint,
        next: Fingerprint,
    },
}

/// Fixed error enum for the phone side. No variant carries context or fingerprints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhoneError {
    /// No locally verified computer fingerprint yet.
    Unbound,
    /// Current connection has not passed connection verification yet (default closed).
    Pending,
    /// Verification did not finish before the deadline.
    Timeout,
    /// Connection generation is no longer current (superseded or unknown).
    Stale,
    /// Connection was closed (disconnected).
    Closed,
    /// Connection or gate was revoked.
    Revoked,
    /// The encrypted connection handshake failed.
    HandshakeFailed,
    /// The bound computer identity changed (device swap).
    DeviceChanged,
    /// The connection-verified fingerprint does not match the locally bound fingerprint.
    FingerprintMismatch,
}

/// Result reported by the simulated encrypted-channel attestation for this connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelReport {
    /// Handshake succeeded and yielded the peer computer's public-key fingerprint.
    Verified(Fingerprint),
    /// Handshake failed; no fingerprint is trusted.
    HandshakeFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhoneState {
    Verifying,
    Verified(Fingerprint),
    Rejected(PhoneError),
    Closed,
    Revoked,
}

struct PhoneConnection {
    addr: SocketAddr,
    deadline: u64,
    state: PhoneState,
}

/// Phone-side gate. The short-code send closure is invoked only while the current
/// connection generation is verified, still within the binding, and neither closed nor
/// revoked; every other path leaves the closure uncalled.
pub struct PhoneGate {
    namespace: u64,
    binding: Binding,
    next_generation: u64,
    connections: HashMap<PhoneConnectionId, PhoneConnection>,
    by_addr: HashMap<SocketAddr, PhoneConnectionId>,
}

impl PhoneGate {
    /// Starts unbound (first pairing not done).
    pub fn new() -> Self {
        Self {
            namespace: gate_id(),
            binding: Binding::Unbound,
            next_generation: 0,
            connections: HashMap::new(),
            by_addr: HashMap::new(),
        }
    }

    /// Update the locally stored binding (result of the local pairing/first-binding flow).
    /// Invalidate even pending handshakes here. A subsequent change back to the
    /// same fingerprint must never revive an old generation.
    pub fn set_binding(&mut self, binding: Binding) {
        if self.binding == binding {
            return;
        }
        let error = match binding {
            Binding::Unbound => PhoneError::Unbound,
            _ => PhoneError::DeviceChanged,
        };
        for conn in self.connections.values_mut() {
            if matches!(conn.state, PhoneState::Verifying | PhoneState::Verified(_)) {
                conn.state = PhoneState::Rejected(error);
            }
        }
        self.binding = binding;
    }

    /// Accept a new connection to `addr` with a fresh local generation, default closed.
    /// A previous connection from the same address is superseded immediately, so reconnecting
    /// — even to the same address — must be verified from scratch.
    pub fn open(&mut self, addr: SocketAddr, now_ms: u64) -> PhoneConnectionId {
        self.next_generation = self
            .next_generation
            .checked_add(1)
            .expect("generation exhausted");
        let id = PhoneConnectionId(self.next_generation, self.namespace);
        if self.next_generation.is_multiple_of(SWEEP_INTERVAL) {
            self.connections.retain(|_, c| match c.state {
                PhoneState::Verified(_) => true,
                PhoneState::Verifying => now_ms < c.deadline,
                _ => false,
            });
            self.by_addr
                .retain(|_, key| self.connections.contains_key(key));
        }
        if let Some(old) = self.by_addr.insert(addr, id) {
            self.connections.remove(&old);
        }
        self.connections.insert(
            id,
            PhoneConnection {
                addr,
                deadline: now_ms.saturating_add(VERIFY_TIMEOUT_MS),
                state: PhoneState::Verifying,
            },
        );
        id
    }

    fn live<'a>(
        slot: Option<&'a mut PhoneConnection>,
        now_ms: u64,
    ) -> Result<&'a mut PhoneConnection, PhoneError> {
        let conn = slot.ok_or(PhoneError::Stale)?;
        match conn.state {
            PhoneState::Closed => return Err(PhoneError::Closed),
            PhoneState::Revoked => return Err(PhoneError::Revoked),
            PhoneState::Rejected(err) => return Err(err),
            PhoneState::Verifying if now_ms >= conn.deadline => {
                conn.state = PhoneState::Rejected(PhoneError::Timeout);
                return Err(PhoneError::Timeout);
            }
            _ => {}
        }
        Ok(conn)
    }

    /// Apply the simulated encrypted-connection attestation. Blocks when the phone is
    /// unbound, the computer changed, the handshake failed, or the attested fingerprint
    /// differs from the locally checked one; rejections are terminal for this generation.
    pub fn attest_handshake(
        &mut self,
        id: PhoneConnectionId,
        report: ChannelReport,
        now_ms: u64,
    ) -> Result<(), PhoneError> {
        let conn = Self::live(self.connections.get_mut(&id), now_ms)?;
        let bound = match self.binding {
            Binding::Unbound => {
                conn.state = PhoneState::Rejected(PhoneError::Unbound);
                return Err(PhoneError::Unbound);
            }
            Binding::Changed { .. } => {
                conn.state = PhoneState::Rejected(PhoneError::DeviceChanged);
                return Err(PhoneError::DeviceChanged);
            }
            Binding::Bound(fingerprint) => fingerprint,
        };
        match report {
            ChannelReport::HandshakeFailed => {
                conn.state = PhoneState::Rejected(PhoneError::HandshakeFailed);
                Err(PhoneError::HandshakeFailed)
            }
            ChannelReport::Verified(seen) => {
                if seen != bound {
                    conn.state = PhoneState::Rejected(PhoneError::FingerprintMismatch);
                    return Err(PhoneError::FingerprintMismatch);
                }
                conn.state = PhoneState::Verified(bound);
                Ok(())
            }
        }
    }

    /// Call the injected short-code send closure only when the current connection generation
    /// has passed verification and the binding still matches. On every error the closure is
    /// not called at all.
    pub fn send_short_code<R>(
        &mut self,
        id: PhoneConnectionId,
        now_ms: u64,
        send: impl FnOnce() -> R,
    ) -> Result<R, PhoneError> {
        {
            let conn = Self::live(self.connections.get_mut(&id), now_ms)?;
            match conn.state {
                PhoneState::Verifying => return Err(PhoneError::Pending),
                PhoneState::Verified(verified) => match self.binding {
                    Binding::Unbound => return Err(PhoneError::Unbound),
                    Binding::Changed { .. } => return Err(PhoneError::DeviceChanged),
                    Binding::Bound(bound) if bound != verified => {
                        return Err(PhoneError::DeviceChanged);
                    }
                    Binding::Bound(_) => {}
                },
                PhoneState::Rejected(err) => return Err(err),
                PhoneState::Closed => return Err(PhoneError::Closed),
                PhoneState::Revoked => return Err(PhoneError::Revoked),
            }
        }
        Ok(send())
    }

    /// Disconnect: later attestations and code sends on this generation are rejected.
    pub fn close(&mut self, id: PhoneConnectionId) -> Result<(), PhoneError> {
        let addr = {
            let conn = self.connections.get_mut(&id).ok_or(PhoneError::Stale)?;
            match conn.state {
                PhoneState::Revoked => return Err(PhoneError::Revoked),
                _ => {
                    conn.state = PhoneState::Closed;
                    conn.addr
                }
            }
        };
        if self.by_addr.get(&addr) == Some(&id) {
            self.by_addr.remove(&addr);
        }
        Ok(())
    }

    /// Revoke this connection immediately.
    pub fn revoke(&mut self, id: PhoneConnectionId) -> Result<(), PhoneError> {
        let conn = self.connections.get_mut(&id).ok_or(PhoneError::Stale)?;
        conn.state = PhoneState::Revoked;
        Ok(())
    }

    /// Revoke every known connection.
    pub fn revoke_all(&mut self) {
        for conn in self.connections.values_mut() {
            conn.state = PhoneState::Revoked;
        }
        self.by_addr.clear();
    }
}
