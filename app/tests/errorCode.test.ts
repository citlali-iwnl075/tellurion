// @vitest-environment node
// S257 (review-0220-pack 中 7): fixed error codes and diagnostic field filtering.
// Uses a fake local path and placeholder credential to prove nothing raw ever comes back.
import { describe, expect, it } from 'vitest';
import { diagnosticStatus, fixedErrorCode, fixedErrorStatus } from '../src/main/errorCode';

const FAKE_PATH = 'C:\\Users\\fake-user\\AppData\\Roaming\\tellurion\\secret.db';
const FAKE_TOKEN = 'sk-placeholder-0000000000000000';

describe('fixedErrorCode', () => {
  it('keeps fixed codes from the service and the local client', () => {
    expect(fixedErrorCode(new Error('REVISION_CONFLICT'))).toBe('REVISION_CONFLICT');
    expect(fixedErrorCode(new Error('UPLOAD_FAILED'))).toBe('UPLOAD_FAILED');
    expect(fixedErrorCode(new Error('TOO_MANY_RECIPIENTS'))).toBe('TOO_MANY_RECIPIENTS');
    expect(fixedErrorCode('NOT_FOUND')).toBe('NOT_FOUND');
  });

  it('never returns raw messages with fake paths or placeholder credentials', () => {
    const raw = new Error(`spawn ${FAKE_PATH} ENOENT (token ${FAKE_TOKEN})`);
    const code = fixedErrorCode(raw);
    expect(code).toBe('ERROR');
    const json = JSON.stringify({ code });
    expect(json).not.toContain('fake-user');
    expect(json).not.toContain('secret.db');
    expect(json).not.toContain(FAKE_TOKEN);
  });

  it('maps HTTP fallback, timeouts and network failures to fixed codes', () => {
    expect(fixedErrorCode(Object.assign(new Error('HTTP 503'), { status: 503 }))).toBe('HTTP_503');
    expect(fixedErrorCode(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))).toBe('TIMEOUT');
    expect(fixedErrorCode(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe('TIMEOUT');
    expect(fixedErrorCode(new TypeError('fetch failed'))).toBe('NETWORK');
    expect(fixedErrorCode(Object.assign(new Error('socket'), { cause: { code: 'ECONNREFUSED' } }))).toBe('NETWORK');
    expect(fixedErrorCode(Object.assign(new Error('socket'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe('NETWORK');
  });

  it('treats non-errors and free text as ERROR', () => {
    expect(fixedErrorCode(undefined)).toBe('ERROR');
    expect(fixedErrorCode(null)).toBe('ERROR');
    expect(fixedErrorCode({ message: 42 })).toBe('ERROR');
    expect(fixedErrorCode('Service did not start')).toBe('ERROR');
    expect(fixedErrorCode(new Error('Expected absolute paths'))).toBe('ERROR');
  });
});

describe('fixedErrorStatus', () => {
  it('keeps only real HTTP status numbers', () => {
    expect(fixedErrorStatus({ status: 409 })).toBe(409);
    expect(fixedErrorStatus({ status: 503 })).toBe(503);
    expect(fixedErrorStatus({ status: 0 })).toBe(0);
    expect(fixedErrorStatus({ status: -1 })).toBeUndefined();
    expect(fixedErrorStatus({ status: 600 })).toBeUndefined();
    expect(fixedErrorStatus({ status: '500' })).toBeUndefined();
    expect(fixedErrorStatus({ status: Number.NaN })).toBeUndefined();
    expect(fixedErrorStatus(new Error('x'))).toBeUndefined();
    expect(fixedErrorStatus(undefined)).toBeUndefined();
  });
});

describe('diagnosticStatus', () => {
  it('keeps only known fields with fixed values', () => {
    expect(diagnosticStatus({ state: 'ready' })).toEqual({ state: 'ready' });
    expect(diagnosticStatus({ state: 'starting' })).toEqual({ state: 'starting' });
    expect(diagnosticStatus({ state: 'offline', reason: 'missing' })).toEqual({ state: 'offline', reason: 'missing' });
    expect(diagnosticStatus({ state: 'offline', reason: 'start_failed' })).toEqual({ state: 'offline', reason: 'start_failed' });
    expect(diagnosticStatus({ state: 'offline', reason: 'forbidden' })).toEqual({ state: 'offline', reason: 'forbidden' });
  });

  it('drops raw reason text with fake path and placeholder credential', () => {
    const raw = { state: 'offline', reason: `spawn ${FAKE_PATH} ENOENT token=${FAKE_TOKEN}`, extra: FAKE_TOKEN };
    const filtered = diagnosticStatus(raw);
    expect(filtered).toEqual({ state: 'offline', reason: 'unknown' });
    const json = JSON.stringify(filtered);
    expect(json).not.toContain('fake-user');
    expect(json).not.toContain('secret.db');
    expect(json).not.toContain(FAKE_TOKEN);
    expect(diagnosticStatus({ state: 'ready', extra: FAKE_TOKEN })).toEqual({ state: 'ready' });
    expect(diagnosticStatus(undefined)).toEqual({ state: 'starting' });
  });
});
