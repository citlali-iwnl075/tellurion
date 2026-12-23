/**
 * Minimal read-only IMAP client (implicit TLS on port 993).
 *
 * Design constraints:
 * - TLS only, port 993 fixed, certificate + hostname verification always on.
 *   There is intentionally no option to disable verification; tests inject a
 *   local CA through `ca` (and wrap `tlsConnect` to point at a local port).
 * - Only five command shapes ever go over the wire:
 *     LOGIN, EXAMINE (never SELECT), UID SEARCH, UID FETCH (BODY.PEEK[]), LOGOUT.
 *   Credentials are sent as IMAP literals (length-delimited), mailbox name is the
 *   constant "INBOX", and UIDs are validated integers, so user input can never
 *   turn into another command.
 * - Every step has a timeout (20 s by default), responses may split across any
 *   number of TCP chunks, literals are read by exact length, overlong lines and
 *   oversized literals are rejected, and a server BYE aborts immediately.
 * - Errors are fixed codes only; passwords and raw server text never leave this
 *   module.
 */
import nodeTls from 'node:tls';
import { isIP } from 'node:net';

export const IMAP_PORT = 993;
export const IMAP_TIMEOUT_MS = 20_000;
export const IMAP_MAX_LINE_BYTES = 8 * 1024;
export const IMAP_MAX_MESSAGE_BYTES = 256 * 1024;
export const IMAP_MAX_LIST = 50;
export const IMAP_MAILBOX = 'INBOX';
/** Partial fetch: at most 256 KB of the message body, read-only peek. */
export const IMAP_FETCH_DATA_ITEM = `BODY.PEEK[]<0.${IMAP_MAX_MESSAGE_BYTES}>`;
/** Every command family this client is allowed to send. */
export const IMAP_ALLOWED_COMMANDS = ['LOGIN', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'LOGOUT'] as const;

export type ImapErrorCode =
  | 'INVALID_INPUT'
  | 'CONNECT_FAILED'
  | 'AUTH_FAILED'
  | 'MAILBOX_FAILED'
  | 'CMD_FAILED'
  | 'TIMEOUT'
  | 'BYE'
  | 'BAD_REPLY'
  | 'TOO_LARGE';

export type ImapResult<T> = { ok: true; data: T } | { ok: false; code: ImapErrorCode };

export interface ImapMessage {
  uid: number;
  /** Raw RFC 5322 bytes (at most {@link IMAP_MAX_MESSAGE_BYTES}). */
  raw: Uint8Array;
}

export interface ImapListOptions {
  /** How many of the newest messages to list (1..50, default 50). */
  limit?: number;
}

export interface ImapClientOptions {
  host: string;
  user: string;
  password: string;
  /** Extra trust anchor (tests inject a self-signed local CA here). */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Per-step timeout, default {@link IMAP_TIMEOUT_MS}. */
  timeoutMs?: number;
  maxLineBytes?: number;
  maxMessageBytes?: number;
  /**
   * Injectable transport. Always called with port 993, rejectUnauthorized: true
   * and servername set (for DNS names) so hostname verification stays on.
   */
  tlsConnect?: (options: nodeTls.ConnectionOptions) => nodeTls.TLSSocket;
}

export interface ImapClient {
  listMessages(options?: ImapListOptions): Promise<ImapResult<ImapMessage[]>>;
}

// ---------------------------------------------------------------------------
// wire reader

class ImapWireError extends Error {
  constructor(readonly code: ImapErrorCode) {
    super(code);
  }
}

class ImapWire {
  private buffer: Buffer = Buffer.alloc(0);
  private failed: ImapErrorCode | null = null;
  private waiters: Array<() => void> = [];

  push(chunk: Buffer): void {
    if (this.failed) return;
    if (this.buffer.length + chunk.length > 2 * IMAP_MAX_MESSAGE_BYTES) return this.fail('TOO_LARGE');
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    this.wake();
  }

  fail(code: ImapErrorCode): void {
    if (this.failed) return;
    this.failed = code;
    this.wake();
  }

  private wake(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const w of waiting) w();
  }

  private async waitMore(): Promise<void> {
    if (this.failed) throw new ImapWireError(this.failed);
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    if (this.failed) throw new ImapWireError(this.failed);
  }

  async readLine(maxBytes: number): Promise<string> {
    for (;;) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx >= 0) {
        if (idx > maxBytes) throw new ImapWireError('BAD_REPLY');
        const line = this.buffer.subarray(0, idx).toString('latin1');
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      if (this.buffer.length > maxBytes) throw new ImapWireError('BAD_REPLY');
      await this.waitMore();
    }
  }

  async readExact(n: number): Promise<Buffer> {
    const out = Buffer.alloc(n);
    let offset = 0;
    while (offset < n) {
      if (!this.buffer.length) { await this.waitMore(); continue; }
      const count = this.buffer.copy(out, offset, 0, n - offset);
      this.buffer = this.buffer.subarray(count);
      offset += count;
    }
    return out;
  }
}

type ResponseLine = { text: string; literal?: Buffer };
type CommandUnit = string | Buffer;

// ---------------------------------------------------------------------------
// session

function isValidHost(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  if (host.length === 0 || host.length > 253) return false;
  if (host !== host.trim()) return false;
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host);
}

function isValidSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

function isValidUid(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

class ImapSession {
  private readonly wire = new ImapWire();
  private tagCounter = 0;
  private readonly maxLineBytes: number;
  private readonly maxLiteralBytes: number;
  private readonly timeoutMs: number;

  private constructor(
    private readonly socket: nodeTls.TLSSocket,
    maxLineBytes: number,
    maxLiteralBytes: number,
    timeoutMs: number
  ) {
    this.maxLineBytes = maxLineBytes;
    this.maxLiteralBytes = maxLiteralBytes;
    this.timeoutMs = timeoutMs;
    socket.on('data', (chunk: Buffer) => this.wire.push(chunk));
    socket.on('end', () => this.wire.fail('BYE'));
    socket.on('close', () => this.wire.fail('BYE'));
    socket.on('error', () => this.wire.fail('BYE'));
  }

  static async open(host: string, options: ImapClientOptions, timeoutMs: number): Promise<ImapSession> {
    const connect = options.tlsConnect ?? defaultTlsConnect;
    const connectOptions: nodeTls.ConnectionOptions = {
      host,
      port: IMAP_PORT,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    };
    if (isIP(host) === 0) connectOptions.servername = host;
    if (options.ca !== undefined) connectOptions.ca = options.ca;

    const socket = await new Promise<nodeTls.TLSSocket>((resolve, reject) => {
      let settled = false;
      let created: nodeTls.TLSSocket | null = null;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => {
          try {
            created?.destroy();
          } catch {
            /* ignore */
          }
          reject(new ImapWireError('TIMEOUT'));
        });
      }, timeoutMs);
      try {
        created = connect(connectOptions);
      } catch {
        finish(() => reject(new ImapWireError('CONNECT_FAILED')));
        return;
      }
      const sock = created;
      sock.once('secureConnect', () => finish(() => resolve(sock)));
      sock.once('error', () => {
        finish(() => {
          try {
            sock.destroy();
          } catch {
            /* ignore */
          }
          reject(new ImapWireError('CONNECT_FAILED'));
        });
      });
    });

    const session = new ImapSession(
      socket,
      Math.min(options.maxLineBytes ?? IMAP_MAX_LINE_BYTES, IMAP_MAX_LINE_BYTES),
      Math.min(options.maxMessageBytes ?? IMAP_MAX_MESSAGE_BYTES, IMAP_MAX_MESSAGE_BYTES),
      timeoutMs
    );
    return session;
  }

  /** Refuse an oversized literal before reading it (saves memory and time). */
  private async readResponse(deadline: number): Promise<ResponseLine[]> {
    const lines: ResponseLine[] = [];
    let bytes = 0;
    for (;;) {
      const text = await this.readLine(deadline);
      const marker = /\{(\d+)\}$/.exec(text);
      if (marker) {
        const n = Number(marker[1]);
        if (!Number.isSafeInteger(n) || n < 0) throw new ImapWireError('BAD_REPLY');
        bytes += n;
        if (bytes > this.maxLiteralBytes || lines.length >= 32) throw new ImapWireError('TOO_LARGE');
        const literal = await this.bounded(this.wire.readExact(n), deadline);
        lines.push({ text, literal });
        continue;
      }
      lines.push({ text });
      return lines;
    }
  }

  private async readLine(deadline: number): Promise<string> {
    return this.bounded(this.wire.readLine(this.maxLineBytes), deadline);
  }

  private bounded<T>(promise: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new ImapWireError('TIMEOUT'));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ImapWireError('TIMEOUT')), remaining);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err instanceof ImapWireError ? err : new ImapWireError('BYE'));
        }
      );
    });
  }

  private nextTag(): string {
    this.tagCounter += 1;
    return `A${this.tagCounter}`;
  }

  private writeRaw(bytes: Buffer, deadline: number): Promise<void> {
    return this.bounded(
      new Promise<void>((resolve, reject) => {
        try {
          this.socket.write(bytes, (err?: Error | null) => {
            if (err) reject(new ImapWireError('BYE'));
            else resolve();
          });
        } catch {
          reject(new ImapWireError('BYE'));
        }
      }),
      deadline
    );
  }

  private async awaitContinuation(tag: string, deadline: number): Promise<'CONTINUE' | 'OK' | 'NO' | 'BAD'> {
    for (;;) {
      const line = await this.readLine(deadline);
      if (line.startsWith('+')) return 'CONTINUE';
      if (line.startsWith('* BYE')) throw new ImapWireError('BYE');
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        if (rest.startsWith('OK')) return 'OK';
        if (rest.startsWith('NO')) return 'NO';
        if (rest.startsWith('BAD')) return 'BAD';
        throw new ImapWireError('BAD_REPLY');
      }
      // Other untagged lines are ignored while waiting for the continuation.
    }
  }

  /**
   * Send one command. String units are protocol text assembled here (never raw
   * user input); Buffer units are sent as IMAP literals after a '+' continuation.
   */
  private async runCommand(
    tag: string,
    units: CommandUnit[],
    deadline: number,
    onUntagged?: (lines: ResponseLine[]) => void
  ): Promise<'OK' | 'NO' | 'BAD'> {
    let piece = tag;
    for (const unit of units) {
      if (typeof unit === 'string') {
        piece += unit;
        continue;
      }
      piece += `{${unit.length}}\r\n`;
      await this.writeRaw(Buffer.from(piece, 'latin1'), deadline);
      piece = '';
      const cont = await this.awaitContinuation(tag, deadline);
      if (cont !== 'CONTINUE') return cont;
      await this.writeRaw(unit, deadline);
    }
    await this.writeRaw(Buffer.from(piece + '\r\n', 'latin1'), deadline);

    for (;;) {
      const lines = await this.readResponse(deadline);
      const first = lines[0]?.text ?? '';
      if (first.startsWith(`${tag} `)) {
        const rest = first.slice(tag.length + 1);
        if (rest.startsWith('OK')) return 'OK';
        if (rest.startsWith('NO')) return 'NO';
        if (rest.startsWith('BAD')) return 'BAD';
        throw new ImapWireError('BAD_REPLY');
      }
      if (first.startsWith('* BYE')) throw new ImapWireError('BYE');
      if (onUntagged) onUntagged(lines);
    }
  }

  private deadline(): number {
    return Date.now() + this.timeoutMs;
  }

  async readGreeting(): Promise<void> {
    const lines = await this.readResponse(this.deadline());
    const first = lines[0]?.text ?? '';
    if (first.startsWith('* BYE')) throw new ImapWireError('BYE');
    if (!first.startsWith('* OK') && !first.startsWith('* PREAUTH')) throw new ImapWireError('BAD_REPLY');
    this.preAuthenticated = first.startsWith('* PREAUTH');
  }

  preAuthenticated = false;

  async login(user: string, password: string): Promise<void> {
    if (this.preAuthenticated) return;
    const tag = this.nextTag();
    const status = await this.runCommand(
      tag,
      [' LOGIN ', Buffer.from(user, 'utf8'), ' ', Buffer.from(password, 'utf8')],
      this.deadline()
    );
    if (status !== 'OK') throw new ImapWireError('AUTH_FAILED');
  }

  async examineInbox(): Promise<number> {
    const tag = this.nextTag();
    let exists = 0;
    const status = await this.runCommand(tag, [` EXAMINE "${IMAP_MAILBOX}"`], this.deadline(), (lines) => {
      for (const line of lines) {
        const m = /^\* (\d+) EXISTS$/.exec(line.text);
        if (m) exists = Number(m[1]);
      }
    });
    if (status !== 'OK') throw new ImapWireError('MAILBOX_FAILED');
    return exists;
  }

  async searchAll(): Promise<number[]> {
    const tag = this.nextTag();
    const uids: number[] = [];
    const status = await this.runCommand(tag, [' UID SEARCH ALL'], this.deadline(), (lines) => {
      for (const line of lines) {
        if (!line.text.startsWith('* SEARCH')) continue;
        const rest = line.text.slice('* SEARCH'.length).trim();
        if (rest.length === 0) continue;
        for (const token of rest.split(/\s+/)) {
          if (!/^\d+$/.test(token)) throw new ImapWireError('BAD_REPLY');
          const uid = Number(token);
          if (!isValidUid(uid)) throw new ImapWireError('BAD_REPLY');
          if (uids.length >= 100_000) throw new ImapWireError('TOO_LARGE');
          uids.push(uid);
        }
      }
    });
    if (status !== 'OK') throw new ImapWireError('CMD_FAILED');
    return uids;
  }

  async fetchPeek(uid: number): Promise<Buffer | null> {
    if (!isValidUid(uid)) throw new ImapWireError('INVALID_INPUT');
    const tag = this.nextTag();
    let literal: Buffer | null = null;
    const status = await this.runCommand(
      tag,
      [' UID FETCH ', String(uid), ` (${IMAP_FETCH_DATA_ITEM})`],
      this.deadline(),
      (lines) => {
        const first = lines[0];
        if (!first) return;
        if (!/^\* \d+ FETCH /.test(first.text)) return;
        const match = /\bUID +(\d+)\b/i.exec(lines.map(line => line.text).join(' '));
        if (match && Number(match[1]) === uid && first.literal && literal === null) literal = first.literal;
      }
    );
    if (status !== 'OK') throw new ImapWireError('CMD_FAILED');
    return literal;
  }

  async logout(): Promise<void> {
    const tag = this.nextTag();
    const deadline = this.deadline();
    try {
      await this.writeRaw(Buffer.from(`${tag} LOGOUT\r\n`, 'latin1'), deadline);
      for (;;) {
        const lines = await this.readResponse(deadline);
        const first = lines[0]?.text ?? '';
        if (first.startsWith(`${tag} `)) return;
      }
    } catch {
      /* best effort: the socket is destroyed right after */
    }
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

function defaultTlsConnect(options: nodeTls.ConnectionOptions): nodeTls.TLSSocket {
  return nodeTls.connect(options);
}

// ---------------------------------------------------------------------------
// public client

export function createImapClient(options: ImapClientOptions): ImapClient {
  return {
    async listMessages(listOptions: ImapListOptions = {}): Promise<ImapResult<ImapMessage[]>> {
      if (!options || typeof options !== 'object') return { ok: false, code: 'INVALID_INPUT' };
      if (!isValidHost(options.host)) return { ok: false, code: 'INVALID_INPUT' };
      if (!isValidSecret(options.user) || !isValidSecret(options.password)) {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      if (options.user.includes('\u0000') || options.password.includes('\u0000')) {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      let limit = listOptions.limit ?? IMAP_MAX_LIST;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      if (limit > IMAP_MAX_LIST) limit = IMAP_MAX_LIST;
      const timeoutMs = options.timeoutMs ?? IMAP_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { ok: false, code: 'INVALID_INPUT' };

      let session: ImapSession | null = null;
      try {
        session = await ImapSession.open(options.host, options, timeoutMs);
        await session.readGreeting();
        await session.login(options.user, options.password);
        await session.examineInbox();
        const allUids = await session.searchAll();
        const unique = Array.from(new Set(allUids)).sort((a, b) => a - b);
        const picked = unique.slice(-limit);
        const messages: ImapMessage[] = [];
        for (const uid of picked) {
          const raw = await session.fetchPeek(uid);
          if (raw !== null) messages.push({ uid, raw });
        }
        await session.logout();
        return { ok: true, data: messages };
      } catch (err) {
        return { ok: false, code: err instanceof ImapWireError ? err.code : 'BAD_REPLY' };
      } finally {
        session?.destroy();
      }
    },
  };
}
