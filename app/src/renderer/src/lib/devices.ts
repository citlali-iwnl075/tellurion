// 第 6 批 · 设备配对 (protocol/device-pairing.md); shapes from protocol/index.ts. Read on open,
// every 2 s while a code or a request is waiting, and right after any change.
// Changes are never retried automatically: a lost answer only re-reads the page.

import { useCallback, useEffect, useRef, useState } from 'react';
import { serviceBridge, type Result } from '@/lib/service';
import type { Device, DevicePage, DevicePlatform, Invitation, RevokedDevice } from '../../../../../protocol/index';

export type { Candidate, Device, DevicePage, Invitation, Pending, RevokedDevice } from '../../../../../protocol/index';
export type Platform = DevicePlatform;

/** What the service bridge adds for this page (main process only). */
export type PhoneIdentityStatus = { state: 'missing' } | {
  state: 'valid' | 'renewing' | 'expired' | 'clock_error'; pin: string; expiresAt: number; rePairRequired: boolean;
};
export interface DevicesBridge {
  phoneIdentity?(): Promise<Result<PhoneIdentityStatus>>;
  onPhoneIdentity?(cb: () => void): () => void;
  rebuildPhoneIdentity?(expectedPin: string): Promise<Result<PhoneIdentityStatus & {
    identity: PhoneIdentityStatus;
    listener: import('../../../shared/phone/wire').ListenerState;
  }>>;
  phoneLink?(op: 'start' | 'stop' | 'read' | import('../../../shared/phone/wire').PhoneAccess): Promise<Result<import('../../../shared/phone/wire').ListenerState>>;
  devices(): Promise<Result<DevicePage>>;
  createPairing(): Promise<Result<Invitation>>;
  decidePairing(inviteId: string, allow: boolean, fingerprint: string | null, allowWrite?: boolean): Promise<Result<{ device: Device | null }>>;
  revokeDevice(id: string, expectedGeneration: number): Promise<Result<RevokedDevice>>;
}

export function devicesBridge(): DevicesBridge | null {
  const b = serviceBridge() as Partial<DevicesBridge> | undefined;
  return b && typeof b.devices === 'function' && typeof b.createPairing === 'function' && typeof b.decidePairing === 'function' && typeof b.revokeDevice === 'function'
    ? (b as DevicesBridge)
    : null;
}

/** First 16 hex characters in groups of 4: what both screens show to compare. */
export const shortFingerprint = (fp: string) => (fp.slice(0, 16).match(/.{1,4}/g) ?? []).join(' ');
/** 8 digits shown as 4 + 4. */
export const groupedCode = (code: string) => `${code.slice(0, 4)} ${code.slice(4)}`;

export type DeviceError = 'conflict' | 'expired' | 'offline' | 'failed';
export function deviceError(r: Result<unknown>): DeviceError | null {
  if (r.ok) return null;
  if (r.code === 'OFFLINE') return 'offline';
  if (r.status === 409 || r.code === 'REVISION_CONFLICT') return 'conflict';
  if (r.status === 404 || r.code === 'NOT_FOUND') return 'expired';
  return 'failed';
}

const POLL_MS = 2000;

export function useDevicePage() {
  // readAt: when the shown page was read (local clock), so callers can tell a read from before a change.
  const [state, setState] = useState<{ page: DevicePage | null; offset: number; readAt: number; error: DeviceError | null }>({ page: null, offset: 0, readAt: 0, error: null });
  const gen = useRef(0);
  const load = useCallback(async () => {
    const bridge = devicesBridge();
    if (!bridge) return;
    const mine = ++gen.current;
    const startedAt = Date.now();
    let r: Result<DevicePage>;
    try {
      r = await bridge.devices();
    } catch {
      r = { ok: false, code: 'OFFLINE' };
    }
    if (gen.current !== mine) return;
    // The service clock decides expiry; keep the offset so countdowns use it.
    if (r.ok) setState({ page: r.data, offset: r.data.now - Date.now(), readAt: startedAt, error: null });
    else setState((s) => ({ ...s, error: deviceError(r) }));
  }, []);

  useEffect(() => {
    void load();
    return () => {
      gen.current++;
    };
  }, [load]);

  const waiting = !!(state.page?.invitation || state.page?.pending);
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(id);
  }, [waiting, load]);

  return { ...state, reload: load };
}

/** Seconds left on the service clock, ticking once a second while there is a deadline. */
export function useSecondsLeft(expiresAt: number | null, offset: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [expiresAt]);
  if (expiresAt === null) return null;
  return Math.max(0, Math.ceil((expiresAt - (now + offset)) / 1000));
}

export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
