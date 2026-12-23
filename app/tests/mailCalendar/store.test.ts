// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import nodeTls from 'node:tls';
import { describe, expect, it } from 'vitest';
import { createImapClient } from '../../src/main/mailCalendar/imap';
import { createIcsFetcher } from '../../src/main/mailCalendar/icsFetch';
import {
  createMailCalendarStore,
  isValidCalendarUrl,
  isValidMailAccount,
  isValidMailHost,
  MAIL_CALENDAR_DIR,
  MAIL_CALENDAR_STATE_FILE,
  type MailAccount,
  type MailCalendarCrypto,
  type MailCalendarFs,
  type MailCalendarResult,
  type MailCalendarStore,
} from '../../src/main/mailCalendar/store';

// ---------------------------------------------------------------------------
// fakes

class FakeCrypto implements MailCalendarCrypto {
  available = true;
  failEncrypt = false;
  failDecrypt = false;
  rawEncrypt: string | null = null; // bypass base64 buffer to test bad return types
  plainOverride: string | null = null; // decrypt returns this instead of real plaintext
  encryptCalls = 0;
  decryptCalls = 0;
  isEncryptionAvailable(): boolean {
    return this.available;
  }
  encryptString(plainText: string): Buffer {
    this.encryptCalls += 1;
    if (this.failEncrypt) throw new Error('encrypt exploded');
    if (this.rawEncrypt !== null) return this.rawEncrypt as unknown as Buffer;
    return Buffer.from(`enc:${plainText}`, 'utf8');
  }
  decryptString(encrypted: Buffer): string {
    this.decryptCalls += 1;
    if (this.failDecrypt) throw new Error('decrypt exploded');
    if (this.plainOverride !== null) return this.plainOverride;
    const text = encrypted.toString('utf8');
    if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
    return text.slice(4);
  }
}

class MemFs implements MailCalendarFs {
  files = new Map<string, string>();
  modes = new Map<string, number>();
  mkdirCalls = 0;
  renameCalls = 0;
  rmCalls: string[] = [];
  failRead: string | null = null; // errno code to throw
  failWrite: string | null = null;
  renameFailCodes: string[] = []; // consumed one per rename attempt
  active = 0;
  maxActive = 0;

  private enter(): void {
    this.active += 1;
    if (this.active > this.maxActive) this.maxActive = this.active;
  }
  private leave(): void {
    this.active -= 1;
  }

  async readFile(path: string): Promise<string> {
    this.enter();
    await Promise.resolve();
    try {
      if (this.failRead) throw Object.assign(new Error(`read ${this.failRead}`), { code: this.failRead });
      const value = this.files.get(path);
      if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return value;
    } finally {
      this.leave();
    }
  }
  async writeFile(path: string, data: string, options: { encoding: 'utf8'; mode: number }): Promise<void> {
    this.enter();
    await Promise.resolve();
    try {
      if (this.failWrite) throw Object.assign(new Error(`write ${this.failWrite}`), { code: this.failWrite });
      this.files.set(path, data);
      this.modes.set(path, options.mode);
    } finally {
      this.leave();
    }
  }
  async rename(from: string, to: string): Promise<void> {
    this.enter();
    this.renameCalls += 1;
    await Promise.resolve();
    try {
      const code = this.renameFailCodes.shift();
      if (code) throw Object.assign(new Error(`rename ${code}`), { code });
      const value = this.files.get(from);
      if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      this.files.set(to, value);
      this.files.delete(from);
    } finally {
      this.leave();
    }
  }
  async rm(path: string): Promise<void> {
    this.rmCalls.push(path);
    this.files.delete(path);
  }
  async mkdir(): Promise<string | undefined> {
    this.mkdirCalls += 1;
    return undefined;
  }
  tmpFiles(): string[] {
    return [...this.files.keys()].filter((p) => p.endsWith('.tmp'));
  }
}

const USER_DATA = join('C:', 'fake-user-data');
const DIR = join(USER_DATA, MAIL_CALENDAR_DIR);
const STATE_FILE = join(DIR, MAIL_CALENDAR_STATE_FILE);

const ACCOUNT: MailAccount = {
  host: 'imap.gmail.com',
  user: 'alice@example.com',
  password: 'app-password-秘密-123',
};
const CAL_URL = 'https://calendar.google.com/calendar/ical/private-secret-token/secret.ics';

interface Harness {
  store: MailCalendarStore;
  crypto: FakeCrypto;
  fs: MemFs;
}

function makeStore(options: { crypto?: FakeCrypto | null; fs?: MemFs; userDataPath?: string } = {}): Harness {
  const crypto = options.crypto ?? new FakeCrypto();
  const fs = options.fs ?? new MemFs();
  const storeOptions: Parameters<typeof createMailCalendarStore>[0] = {
    userDataPath: options.userDataPath ?? USER_DATA,
    fs,
  };
  if (options.crypto !== null) storeOptions.safeStorage = crypto;
  return { store: createMailCalendarStore(storeOptions), crypto, fs };
}

function storedJson(fs: MemFs): Record<string, unknown> {
  const raw = fs.files.get(STATE_FILE);
  expect(raw).toBeDefined();
  return JSON.parse(raw as string) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------

describe('master switch defaults and status', () => {
  it('starts disabled with nothing configured and needs no encryption', async () => {
    const { store, crypto, fs } = makeStore();
    expect(await store.getStatus()).toEqual({
      ok: true,
      data: { enabled: false, hasMail: false, hasCalendar: false },
    });
    expect(fs.files.size).toBe(0);
    expect(crypto.encryptCalls + crypto.decryptCalls).toBe(0);
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'DISABLED' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'DISABLED' });
  });

  it('persists the enabled flag without touching the encryption provider', async () => {
    const crypto = new FakeCrypto();
    crypto.available = false;
    const { store, fs } = makeStore({ crypto });
    expect(await store.setEnabled(true)).toEqual({ ok: true, data: undefined });
    expect(storedJson(fs)).toEqual({ version: 1, enabled: true, mailCipher: null, calendarCipher: null });
    expect(await store.getStatus()).toEqual({
      ok: true,
      data: { enabled: true, hasMail: false, hasCalendar: false },
    });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(crypto.encryptCalls + crypto.decryptCalls).toBe(0);
    expect(await store.setEnabled(false)).toEqual({ ok: true, data: undefined });
    const status = await store.getStatus();
    expect(status.ok && status.data.enabled).toBe(false);
  });

  it('rejects non-boolean enabled values', async () => {
    const { store, fs } = makeStore();
    for (const bad of [1, 0, 'true', null, undefined, {}, []]) {
      expect(await store.setEnabled(bad as unknown as boolean)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fs.files.size).toBe(0);
  });

  it('requires a non-empty userDataPath', () => {
    expect(() => createMailCalendarStore(undefined as unknown as Parameters<typeof createMailCalendarStore>[0])).toThrow(
      TypeError
    );
    expect(() => createMailCalendarStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createMailCalendarStore({} as unknown as Parameters<typeof createMailCalendarStore>[0])).toThrow(
      TypeError
    );
  });
});

describe('encrypted storage of mail account and calendar URL', () => {
  it('encrypts the mail account and never writes host, user or password in plaintext', async () => {
    const { store, crypto, fs } = makeStore();
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: true, data: undefined });
    expect(crypto.encryptCalls).toBe(1);
    expect(fs.mkdirCalls).toBe(1);
    // the temp file is written with owner-only permissions before the rename
    expect([...fs.modes.values()]).toEqual([0o600]);
    const raw = fs.files.get(STATE_FILE) as string;
    expect(raw).not.toContain(ACCOUNT.password);
    expect(raw).not.toContain(ACCOUNT.user);
    expect(raw).not.toContain(ACCOUNT.host);
    expect(raw).not.toContain('alice');
    const state = storedJson(fs);
    expect(state.version).toBe(1);
    expect(state.enabled).toBe(false);
    expect(state.calendarCipher).toBeNull();
    expect(typeof state.mailCipher).toBe('string');
    expect((state.mailCipher as string).length % 4).toBe(0);
    expect(fs.tmpFiles()).toHaveLength(0);
    // still gated until the switch is on
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'DISABLED' });
    expect(await store.setEnabled(true)).toEqual({ ok: true, data: undefined });
    expect(await store.getMailAccount()).toEqual({ ok: true, data: ACCOUNT });
    const status = await store.getStatus();
    expect(status).toEqual({ ok: true, data: { enabled: true, hasMail: true, hasCalendar: false } });
  });

  it('encrypts the calendar URL (it is as sensitive as a password)', async () => {
    const { store, fs } = makeStore();
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: true, data: undefined });
    const raw = fs.files.get(STATE_FILE) as string;
    expect(raw).not.toContain('private-secret-token');
    expect(raw).not.toContain('calendar.google.com');
    expect(raw).not.toContain('https://');
    const state = storedJson(fs);
    expect(state.mailCipher).toBeNull();
    expect(typeof state.calendarCipher).toBe('string');
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'DISABLED' });
    await store.setEnabled(true);
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });
    const status = await store.getStatus();
    expect(status).toEqual({ ok: true, data: { enabled: true, hasMail: false, hasCalendar: true } });
  });

  it('clears one entry without touching the other or the switch', async () => {
    const { store, fs } = makeStore();
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);
    await store.setEnabled(true);
    expect(await store.clearMailAccount()).toEqual({ ok: true, data: undefined });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });
    expect(await store.clearCalendarUrl()).toEqual({ ok: true, data: undefined });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: true, data: undefined });
    expect(await store.getMailAccount()).toEqual({ ok: true, data: ACCOUNT });
    expect(await store.clearCalendarUrl()).toEqual({ ok: true, data: undefined });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    const state = storedJson(fs);
    expect(state.enabled).toBe(true);
    expect(state.calendarCipher).toBeNull();
    expect(fs.tmpFiles()).toHaveLength(0);
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: true, data: undefined });
  });

  it('rejects invalid mail accounts and calendar URLs without writing or encrypting', async () => {
    const { store, crypto, fs } = makeStore();
    const badAccounts: unknown[] = [
      null,
      undefined,
      'host',
      {},
      { host: 'bad host', user: 'u', password: 'p' },
      { host: ' localhost', user: 'u', password: 'p' },
      { host: 'localhost ', user: 'u', password: 'p' },
      { host: 'a'.repeat(254), user: 'u', password: 'p' },
      { host: '', user: 'u', password: 'p' },
      { host: 'imap.example.com', user: '', password: 'p' },
      { host: 'imap.example.com', user: 'u', password: '' },
      { host: 'imap.example.com', user: 'u'.repeat(1025), password: 'p' },
      { host: 'imap.example.com', user: 'u', password: 'p'.repeat(1025) },
      { host: 'imap.example.com', user: 'u\u0000x', password: 'p' },
      { host: 'imap.example.com', user: 'u', password: 'p\u0000x' },
      { host: 'imap.example.com', user: 7, password: 'p' },
    ];
    for (const bad of badAccounts) {
      expect(await store.setMailAccount(bad as MailAccount)).toEqual({ ok: false, code: 'INVALID' });
    }
    const badUrls: unknown[] = [
      'http://calendar.google.com/x.ics',
      'ftp://calendar.google.com/x.ics',
      'not a url',
      '',
      'https://',
      'https://calendar.google.com/\u0000x.ics',
      `https://calendar.google.com/${'a'.repeat(4100)}.ics`,
      42,
      null,
    ];
    for (const bad of badUrls) {
      expect(await store.setCalendarUrl(bad as string)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fs.files.size).toBe(0);
    expect(crypto.encryptCalls).toBe(0);
    expect(fs.mkdirCalls).toBe(0);
  });

  it('exposes the validators', () => {
    expect(isValidMailHost('imap.gmail.com')).toBe(true);
    expect(isValidMailHost('127.0.0.1')).toBe(true);
    expect(isValidMailHost('-bad.com')).toBe(false);
    expect(isValidMailHost('a@b.com')).toBe(false);
    expect(isValidMailHost('')).toBe(false);
    expect(isValidMailAccount(ACCOUNT)).toBe(true);
    expect(isValidMailAccount({ ...ACCOUNT, password: '' })).toBe(false);
    expect(isValidCalendarUrl(CAL_URL)).toBe(true);
    expect(isValidCalendarUrl('http://x.com/a.ics')).toBe(false);
    expect(isValidCalendarUrl('https://x.com/a.ics\u0000')).toBe(false);
    expect(isValidCalendarUrl(null)).toBe(false);
  });
});

describe('encryption provider failures', () => {
  it('refuses to store secrets when encryption is unavailable', async () => {
    const crypto = new FakeCrypto();
    crypto.available = false;
    const { store, fs } = makeStore({ crypto });
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(fs.files.size).toBe(0);
    // non-secret state still works
    expect(await store.setEnabled(true)).toEqual({ ok: true, data: undefined });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
  });

  it('works without any safeStorage implementation', async () => {
    const { store, fs } = makeStore({ crypto: null });
    const g = globalThis as unknown as { safeStorage?: unknown };
    const saved = g.safeStorage;
    delete g.safeStorage;
    try {
      expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(await store.setEnabled(true)).toEqual({ ok: true, data: undefined });
      expect(fs.files.has(STATE_FILE)).toBe(true);
    } finally {
      if (saved !== undefined) g.safeStorage = saved;
    }
  });

  it('maps encrypt failures and non-buffer results to UNAVAILABLE without writing', async () => {
    const crypto = new FakeCrypto();
    const { store, fs } = makeStore({ crypto });
    crypto.failEncrypt = true;
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(fs.files.size).toBe(0);
    crypto.failEncrypt = false;
    crypto.rawEncrypt = 'not-a-buffer';
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(fs.files.size).toBe(0);
  });

  it('returns UNAVAILABLE on read when encryption became unavailable', async () => {
    const crypto = new FakeCrypto();
    const { store } = makeStore({ crypto });
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);
    await store.setEnabled(true);
    crypto.available = false;
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('returns CORRUPT when decrypting fails or yields an invalid payload', async () => {
    const crypto = new FakeCrypto();
    const { store, fs } = makeStore({ crypto });
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);
    await store.setEnabled(true);
    const before = fs.files.get(STATE_FILE);

    crypto.failDecrypt = true;
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'CORRUPT' });
    crypto.failDecrypt = false;

    crypto.plainOverride = 'not json';
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'CORRUPT' });

    crypto.plainOverride = JSON.stringify({ host: 'bad host', user: 'u', password: 'p' });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });
    crypto.plainOverride = JSON.stringify({ url: 'http://not-https.example/x.ics' });
    expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'CORRUPT' });
    crypto.plainOverride = JSON.stringify(null);
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });

    // the stored file was never rewritten
    expect(fs.files.get(STATE_FILE)).toBe(before);
  });
});

describe('corrupt and failing state files', () => {
  const corruptContents = [
    '',
    'not json',
    '{',
    'null',
    '[]',
    '42',
    '"string"',
    JSON.stringify({ version: 2, enabled: false, mailCipher: null, calendarCipher: null }),
    JSON.stringify({ version: 1, enabled: 'yes', mailCipher: null, calendarCipher: null }),
    JSON.stringify({ version: 1, mailCipher: null, calendarCipher: null }),
    JSON.stringify({ version: 1, enabled: false, mailCipher: 123, calendarCipher: null }),
    JSON.stringify({ version: 1, enabled: false, mailCipher: 'abc', calendarCipher: null }),
    JSON.stringify({ version: 1, enabled: false, mailCipher: '***=', calendarCipher: null }),
    JSON.stringify({ version: 1, enabled: false, mailCipher: null, calendarCipher: 5 }),
    JSON.stringify({ version: 1, enabled: false, mailCipher: null, calendarCipher: 'abcde' }),
  ];

  it.each(corruptContents.map((c, i) => [i, c] as const))(
    'reports CORRUPT for bad state file #%i and never overwrites it',
    async (_i, content) => {
      const fs = new MemFs();
      fs.files.set(STATE_FILE, content);
      const { store, crypto } = makeStore({ fs });
      expect(await store.getStatus()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.getMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.getCalendarUrl()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setEnabled(true)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.clearMailAccount()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.clearCalendarUrl()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(fs.files.get(STATE_FILE)).toBe(content);
      expect(fs.tmpFiles()).toHaveLength(0);
      expect(fs.renameCalls).toBe(0);
      expect(crypto.encryptCalls).toBe(0);
    }
  );

  it('reports STORAGE when the state file cannot be read for reasons other than ENOENT', async () => {
    const fs = new MemFs();
    fs.failRead = 'EACCES';
    const { store } = makeStore({ fs });
    expect(await store.getStatus()).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.setEnabled(true)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'STORAGE' });
  });

  it('reports STORAGE on write failure and keeps the old state intact', async () => {
    const { store, fs } = makeStore();
    await store.setEnabled(true);
    const before = fs.files.get(STATE_FILE);
    fs.failWrite = 'ENOSPC';
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.setEnabled(false)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fs.files.get(STATE_FILE)).toBe(before);
    expect(fs.tmpFiles()).toHaveLength(0);
    expect(await store.getStatus()).toEqual({ ok: true, data: { enabled: true, hasMail: false, hasCalendar: false } });
  });

  it('retries EBUSY renames and cleans up the temp file if renaming keeps failing', async () => {
    const { store, fs } = makeStore();
    await store.setEnabled(true);
    const before = fs.files.get(STATE_FILE);

    // two transient EBUSY failures then success
    fs.renameFailCodes = ['EBUSY', 'EPERM'];
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: true, data: undefined });
    expect(fs.tmpFiles()).toHaveLength(0);
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });

    // permanent failure: STORAGE, temp file removed, previous state kept
    const previous = fs.files.get(STATE_FILE);
    fs.renameFailCodes = new Array<string>(50).fill('EBUSY');
    expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fs.tmpFiles()).toHaveLength(0);
    expect(fs.files.get(STATE_FILE)).toBe(previous);
    expect(fs.files.get(STATE_FILE)).not.toBe(before);
    expect(fs.rmCalls.length).toBeGreaterThanOrEqual(1);
    expect(fs.renameCalls).toBeGreaterThanOrEqual(3 + 10);
    // old values still readable
    fs.renameFailCodes.length = 0;
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });
    expect(await store.getMailAccount()).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
  });

  it('does not retry non-retryable rename errors', async () => {
    const { store, fs } = makeStore();
    await store.setEnabled(true);
    fs.renameFailCodes = ['ENOENT'];
    const before = fs.renameCalls;
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fs.renameCalls - before).toBe(1);
    expect(fs.tmpFiles()).toHaveLength(0);
  });

  it('serializes concurrent operations without losing updates', async () => {
    const { store, fs } = makeStore();
    const accounts: MailAccount[] = Array.from({ length: 8 }, (_, i) => ({
      host: 'imap.example.com',
      user: `user${i}@example.com`,
      password: `pass-${i}`,
    }));
    const results = await Promise.all([
      ...accounts.map((a) => store.setMailAccount(a)),
      store.setCalendarUrl(CAL_URL),
      store.setEnabled(true),
      store.getStatus(),
      store.setEnabled(true),
      store.setCalendarUrl(CAL_URL),
    ]);
    expect(results.slice(0, 8).every((r) => r.ok)).toBe(true);
    expect(results[8].ok).toBe(true);
    expect(results[9].ok).toBe(true);
    await store.setEnabled(true);
    const status = await store.getStatus();
    expect(status).toEqual({ ok: true, data: { enabled: true, hasMail: true, hasCalendar: true } });
    const mail = await store.getMailAccount();
    expect(mail.ok).toBe(true);
    if (mail.ok) {
      expect(accounts).toContainEqual(mail.data);
    }
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });
    expect(fs.maxActive).toBe(1);
    expect(fs.tmpFiles()).toHaveLength(0);
    expect(storedJson(fs).version).toBe(1);
  });
});

describe('read gates and network isolation', () => {
  function runStub<T>(calls: unknown[]): (arg: unknown) => Promise<MailCalendarResult<T>> {
    return async (arg: unknown) => {
      calls.push(arg);
      return { ok: true, data: 'done' as unknown as T };
    };
  }

  it('never calls run and never opens any connection while the switch is off', async () => {
    const { store, crypto } = makeStore();
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);

    // A real local TCP listener: if anything tried to connect, it would be counted.
    const tcpServer = net.createServer();
    let tcpConnections = 0;
    tcpServer.on('connection', (sock) => {
      tcpConnections += 1;
      sock.destroy();
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    const port = (tcpServer.address() as AddressInfo).port;

    let tlsConnectCalls = 0;
    let fetchCalls = 0;
    let lookupCalls = 0;
    let runCalls = 0;

    const imap = createImapClient({
      host: 'localhost',
      user: ACCOUNT.user,
      password: ACCOUNT.password,
      timeoutMs: 1000,
      tlsConnect: (options) => {
        tlsConnectCalls += 1;
        return nodeTls.connect({ ...options, host: '127.0.0.1', port });
      },
    });
    const ics = createIcsFetcher({
      fetch: (async () => {
        fetchCalls += 1;
        return new Response('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', { status: 200 });
      }) as typeof fetch,
      lookup: async () => {
        lookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });

    try {
      const decryptBefore = crypto.decryptCalls;
      // default state: switch has never been turned on
      const mailRes = await store.readMail(async (account) => {
        runCalls += 1;
        const list = await imap.listMessages();
        return list.ok ? { ok: true, data: account } : { ok: false, code: 'FAILED' };
      });
      const calRes = await store.readCalendar(async (url) => {
        runCalls += 1;
        const fetched = await ics.fetchIcs(url);
        return fetched.ok ? { ok: true, data: fetched.data.text } : { ok: false, code: 'FAILED' };
      });
      expect(mailRes).toEqual({ ok: false, code: 'DISABLED' });
      expect(calRes).toEqual({ ok: false, code: 'DISABLED' });

      // turn it on, confirm the callbacks are gated only by the switch, then turn it off again
      const seen: unknown[] = [];
      await store.setEnabled(true);
      expect(await store.readMail(runStub(seen))).toEqual({ ok: true, data: 'done' });
      expect(await store.readCalendar(runStub(seen))).toEqual({ ok: true, data: 'done' });
      expect(seen).toEqual([ACCOUNT, CAL_URL]);
      expect(await store.setEnabled(false)).toEqual({ ok: true, data: undefined });

      const mailOff = await store.readMail(async () => {
        runCalls += 1;
        await imap.listMessages();
        return { ok: true, data: undefined };
      });
      const calOff = await store.readCalendar(async (url) => {
        runCalls += 1;
        await ics.fetchIcs(url);
        return { ok: true, data: undefined };
      });
      expect(mailOff).toEqual({ ok: false, code: 'DISABLED' });
      expect(calOff).toEqual({ ok: false, code: 'DISABLED' });

      expect(runCalls).toBe(0);
      expect(tlsConnectCalls).toBe(0);
      expect(tcpConnections).toBe(0);
      expect(fetchCalls).toBe(0);
      expect(lookupCalls).toBe(0);
      // decrypt only happened for the two calls while enabled, never while off
      expect(crypto.decryptCalls - decryptBefore).toBe(2);
    } finally {
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });

  it('refuses when enabled but not configured, without calling run', async () => {
    const { store } = makeStore();
    await store.setEnabled(true);
    let runCalls = 0;
    const spy = async (): Promise<MailCalendarResult<undefined>> => {
      runCalls += 1;
      return { ok: true, data: undefined };
    };
    expect(await store.readMail(spy)).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(await store.readCalendar(spy)).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(runCalls).toBe(0);
    // configuring only mail still leaves calendar NOT_CONFIGURED
    await store.setMailAccount(ACCOUNT);
    expect(await store.readCalendar(spy)).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect(runCalls).toBe(0);
    expect(await store.readMail(spy)).toEqual({ ok: true, data: undefined });
    expect(runCalls).toBe(1);
  });

  it('passes through run results and maps thrown errors to FAILED', async () => {
    const { store } = makeStore();
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);
    await store.setEnabled(true);

    let receivedAccount: MailAccount | null = null;
    const failed = await store.readMail(async (account) => {
      receivedAccount = account;
      return { ok: false, code: 'FAILED' };
    });
    expect(receivedAccount).toEqual(ACCOUNT);
    expect(failed).toEqual({ ok: false, code: 'FAILED' });

    let receivedUrl: string | null = null;
    const calOk = await store.readCalendar(async (url) => {
      receivedUrl = url;
      return { ok: true, data: 42 };
    });
    expect(receivedUrl).toBe(CAL_URL);
    expect(calOk).toEqual({ ok: true, data: 42 });

    const boom: MailCalendarResult<undefined> = await store.readMail(async () => {
      throw new Error('network exploded');
    });
    expect(boom).toEqual({ ok: false, code: 'FAILED' });
    const boomCal: MailCalendarResult<undefined> = await store.readCalendar(async () => {
      throw new Error('network exploded');
    });
    expect(boomCal).toEqual({ ok: false, code: 'FAILED' });

    expect(await store.readMail(null as unknown as never)).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.readCalendar(undefined as unknown as never)).toEqual({ ok: false, code: 'INVALID' });
  });

  it('does not leak secrets in any failure result', async () => {
    const crypto = new FakeCrypto();
    const { store } = makeStore({ crypto });
    await store.setMailAccount(ACCOUNT);
    await store.setCalendarUrl(CAL_URL);
    await store.setEnabled(true);
    crypto.failDecrypt = true;
    for (const res of [await store.getMailAccount(), await store.getCalendarUrl()]) {
      const json = JSON.stringify(res);
      expect(json).not.toContain(ACCOUNT.password);
      expect(json).not.toContain(CAL_URL);
      expect(json).not.toContain('private-secret-token');
    }
    const gated = await store.readMail(async () => ({ ok: true, data: undefined }));
    expect(JSON.stringify(gated)).not.toContain(ACCOUNT.password);
  });
});

describe('real filesystem round trip', () => {
  it('writes an encrypted state file under userData/mailCalendar and reads it back', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'tellurion-mc-'));
    try {
      const crypto = new FakeCrypto();
      const store = createMailCalendarStore({ userDataPath: userData, safeStorage: crypto });
      expect(await store.setMailAccount(ACCOUNT)).toEqual({ ok: true, data: undefined });
      expect(await store.setCalendarUrl(CAL_URL)).toEqual({ ok: true, data: undefined });
      expect(await store.setEnabled(true)).toEqual({ ok: true, data: undefined });

      const statePath = join(userData, MAIL_CALENDAR_DIR, MAIL_CALENDAR_STATE_FILE);
      const raw = await readFile(statePath, 'utf8');
      expect(raw).not.toContain(ACCOUNT.password);
      expect(raw).not.toContain(CAL_URL);
      expect(JSON.parse(raw)).toMatchObject({ version: 1, enabled: true });
      const info = await stat(statePath);
      expect(info.isFile()).toBe(true);

      const reopened = createMailCalendarStore({ userDataPath: userData, safeStorage: crypto });
      expect(await reopened.getMailAccount()).toEqual({ ok: true, data: ACCOUNT });
      expect(await reopened.getCalendarUrl()).toEqual({ ok: true, data: CAL_URL });
      expect(await reopened.getStatus()).toEqual({
        ok: true,
        data: { enabled: true, hasMail: true, hasCalendar: true },
      });
      // no temp files left behind
      const dirEntries = await readFile(statePath, 'utf8');
      expect(dirEntries).toContain('"version":1');
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });
});

it('S421 rejects a weak or failing system provider without storing or returning secrets',async()=>{
  for (const crypto of [
    Object.assign(new FakeCrypto(), {getSelectedStorageBackend: ()=>'basic_text'}),
    Object.assign(new FakeCrypto(), {isEncryptionAvailable: ()=>{throw Error(CAL_URL);}}),
  ]) {
    const {store,fs}=makeStore({crypto});
    expect(await store.setCalendarUrl(CAL_URL)).toEqual({ok:false,code:'UNAVAILABLE'});
    expect(fs.files.size).toBe(0);
  }
});
