// @vitest-environment node
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import nodeTls from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  createImapClient,
  IMAP_ALLOWED_COMMANDS,
  IMAP_FETCH_DATA_ITEM,
  IMAP_MAX_LIST,
  IMAP_MAX_MESSAGE_BYTES,
  IMAP_PORT,
  IMAP_TIMEOUT_MS,
  type ImapClient,
  type ImapClientOptions,
  type ImapMessage,
  type ImapResult,
} from '../../src/main/mailCalendar/imap';

const fx = (name: string): Buffer => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const LOCAL_CERT = fx('localhost-cert.pem');
const LOCAL_KEY = fx('localhost-key.pem');
const OTHER_CA = fx('other-ca-cert.pem');
const WRONG_HOST_CERT = fx('wronghost-cert.pem');
const WRONG_HOST_KEY = fx('wronghost-key.pem');

// ---------------------------------------------------------------------------
// fake IMAP server over real TLS (self-signed local CA, injected via `ca`)

interface RecordedCommand {
  raw: string; // decoded latin1, literal payloads inlined
  firstLine: string;
  tag: string;
  verb: string;
  literals: Buffer[];
}

interface FakeCtx {
  send(data: string | Buffer): Promise<void>;
  end(): void;
  destroy(): void;
}

interface FakeSetup {
  greeting?: string; // default '* OK fake IMAP ready\r\n'; '' sends nothing
  cert?: Buffer;
  key?: Buffer;
  segment?: boolean; // deliver every write one byte at a time
  onCommand?: (cmd: RecordedCommand, ctx: FakeCtx) => unknown;
}

interface FakeServer {
  port: number;
  commands: RecordedCommand[];
  connections: () => number;
  closed: () => number;
  stop: () => Promise<void>;
}

class Conn {
  private buf = Buffer.alloc(0);
  private ended = false;
  private notify: (() => void) | null = null;

  constructor(sock: nodeTls.TLSSocket) {
    sock.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
      this.wake();
    });
    const finish = () => {
      this.ended = true;
      this.wake();
    };
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', finish);
  }

  private wake(): void {
    const n = this.notify;
    this.notify = null;
    n?.();
  }

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    await new Promise<void>((resolve) => {
      this.notify = resolve;
    });
    return !this.ended || this.buf.length > 0;
  }

  async readLine(): Promise<string | null> {
    for (;;) {
      const idx = this.buf.indexOf('\r\n');
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 2);
        return line;
      }
      if (!(await this.more()) && this.buf.indexOf('\r\n') < 0) return null;
    }
  }

  async readExact(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) {
      if (!(await this.more())) {
        if (this.buf.length < n) return null;
      }
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }
}

function verbOf(firstLine: string): string {
  const parts = firstLine.split(' ');
  const verb = (parts[1] ?? '').toUpperCase();
  if (verb === 'UID') return `UID ${(parts[2] ?? '').toUpperCase()}`;
  return verb;
}

async function readCommand(conn: Conn, sendText: (text: string) => Promise<void>): Promise<RecordedCommand | null> {
  let raw = '';
  let firstLine = '';
  const literals: Buffer[] = [];
  for (;;) {
    const line = await conn.readLine();
    if (line === null) return null;
    if (firstLine === '') firstLine = line;
    raw += `${line}\r\n`;
    const marker = /\{(\d+)\}$/.exec(line);
    if (!marker) break;
    await sendText('+ go ahead\r\n');
    const n = Number(marker[1]);
    const bytes = await conn.readExact(n);
    if (bytes === null) return null;
    literals.push(bytes);
    raw += bytes.toString('latin1');
  }
  const tag = firstLine.split(' ')[0] ?? '';
  return { raw, firstLine, tag, verb: verbOf(firstLine), literals };
}

async function startFake(setup: FakeSetup = {}): Promise<FakeServer> {
  const commands: RecordedCommand[] = [];
  const sockets = new Set<nodeTls.TLSSocket>();
  let connections = 0;
  let tcpConnections = 0;
  let closedCount = 0;
  const server = nodeTls.createServer(
    { key: setup.key ?? LOCAL_KEY, cert: setup.cert ?? LOCAL_CERT },
    (sock) => {
      connections += 1;
      sockets.add(sock);
      sock.on('close', () => {
        sockets.delete(sock);
        closedCount += 1;
      });
      sock.on('error', () => sockets.delete(sock));
      const conn = new Conn(sock);
      const send = async (data: string | Buffer): Promise<void> => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
        if (!setup.segment) {
          if (!sock.destroyed) sock.write(buf);
          return;
        }
        for (let i = 0; i < buf.length; i++) {
          if (sock.destroyed) return;
          sock.write(buf.subarray(i, i + 1));
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      const ctx: FakeCtx = {
        send,
        end: () => sock.end(),
        destroy: () => sock.destroy(),
      };
      void (async () => {
        const greeting = setup.greeting ?? '* OK fake IMAP ready\r\n';
        if (greeting.length > 0) await send(greeting);
        for (;;) {
          const cmd = await readCommand(conn, (text) => send(text));
          if (cmd === null) return;
          commands.push(cmd);
          if (setup.onCommand) await setup.onCommand(cmd, ctx);
        }
      })().catch(() => {
        /* connection closed mid-test */
      });
    }
  );
  server.on('connection', () => {
    tcpConnections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    commands,
    connections: () => Math.max(connections, tcpConnections),
    closed: () => closedCount,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function makeClient(
  port: number,
  overrides: Partial<ImapClientOptions> = {},
  seen?: Array<Record<string, unknown>>
): ImapClient {
  return createImapClient({
    host: 'localhost',
    user: 'alice@example.com',
    password: 'app-password-1',
    ca: LOCAL_CERT,
    timeoutMs: 4000,
    tlsConnect: (options) => {
      seen?.push({ ...options });
      return nodeTls.connect({ ...options, host: '127.0.0.1', port });
    },
    ...overrides,
  });
}

interface ScriptMessage {
  uid: number;
  raw: Buffer;
}

/** Standard read-only server script; hooks can override one verb's reply. */
function inboxScript(
  messages: ScriptMessage[],
  override?: (cmd: RecordedCommand, ctx: FakeCtx) => Promise<boolean> | boolean
): (cmd: RecordedCommand, ctx: FakeCtx) => Promise<void> {
  return async (cmd, ctx) => {
    if (override && (await override(cmd, ctx))) return;
    if (cmd.verb === 'LOGIN') {
      await ctx.send(`${cmd.tag} OK [CAPABILITY IMAP4rev1] logged in\r\n`);
    } else if (cmd.verb === 'EXAMINE') {
      await ctx.send(
        `* ${messages.length} EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Seen)\r\n${cmd.tag} OK [READ-ONLY] EXAMINE completed\r\n`
      );
    } else if (cmd.verb === 'UID SEARCH') {
      await ctx.send(`* SEARCH ${messages.map((m) => m.uid).join(' ')}\r\n${cmd.tag} OK SEARCH completed\r\n`);
    } else if (cmd.verb === 'UID FETCH') {
      const m = / UID FETCH (\d+) /.exec(`${cmd.firstLine} `);
      const uid = Number(m?.[1] ?? 0);
      const msg = messages.find((x) => x.uid === uid);
      if (!msg) {
        await ctx.send(`${cmd.tag} OK FETCH completed\r\n`);
        return;
      }
      await ctx.send(`* ${uid} FETCH (UID ${uid} BODY[] {${msg.raw.length}}\r\n`);
      await ctx.send(msg.raw);
      await ctx.send(`)\r\n${cmd.tag} OK FETCH completed\r\n`);
    } else if (cmd.verb === 'LOGOUT') {
      await ctx.send(`* BYE logging out\r\n${cmd.tag} OK LOGOUT completed\r\n`);
    } else {
      await ctx.send(`${cmd.tag} BAD unknown command\r\n`);
    }
  };
}

const FORBIDDEN_STATE_COMMAND =
  /\b(SELECT|STORE|EXPUNGE|APPEND|COPY|MOVE|CREATE|DELETE|RENAME|SUBSCRIBE|UNSUBSCRIBE|CLOSE|UNSELECT|STATUS|LIST|LSUB|FLAGS|CHECK|IDLE|SETACL|DELETEACL)\b/;

const TRICKY_RAW = Buffer.from(
  [
    'From: Alice <alice@example.com>',
    'To: bob@example.com',
    'Subject: tricky {5} literal',
    '',
    'A5 OK not a tagged reply',
    '* BYE not a real bye',
    '.',
    '',
  ].join('\r\n'),
  'latin1'
);

describe('imap client', () => {
  it('lists newest messages over implicit TLS using only read-only commands', async () => {
    const raw1 = Buffer.from('From: a@example.com\r\nSubject: one\r\n\r\nhello\r\n', 'latin1');
    const raw2 = Buffer.concat([Buffer.from('Subject: two\r\n\r\n', 'latin1'), Buffer.from([0x80, 0xff, 0x00, 0x0d, 0x0a])]);
    const raw3 = Buffer.from('Subject: three\r\n\r\nthird\r\n', 'latin1');
    const server = await startFake({
      onCommand: inboxScript([
        { uid: 3, raw: raw3 },
        { uid: 1, raw: raw1 },
        { uid: 2, raw: raw2 },
      ]),
    });
    try {
      const seen: Array<Record<string, unknown>> = [];
      const client = makeClient(server.port, {}, seen);
      const result = await client.listMessages();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // deduped, ascending by UID, each raw body byte-exact
      expect(result.data.map((m) => m.uid)).toEqual([1, 2, 3]);
      expect(Buffer.from(result.data[0].raw).equals(raw1)).toBe(true);
      expect(Buffer.from(result.data[1].raw).equals(raw2)).toBe(true);
      expect(Buffer.from(result.data[2].raw).equals(raw3)).toBe(true);

      // transport was asked for implicit TLS on 993 with verification on
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        host: 'localhost',
        port: IMAP_PORT,
        rejectUnauthorized: true,
        servername: 'localhost',
        minVersion: 'TLSv1.2',
      });
      expect(seen[0].rejectUnauthorized).not.toBe(false);
      expect(String(seen[0].ca)).toContain('BEGIN CERTIFICATE');

      // command sequence: LOGIN(literal), EXAMINE INBOX, UID SEARCH ALL,
      // UID FETCH BODY.PEEK partial, per message, then LOGOUT.
      const verbs = server.commands.map((c) => c.verb);
      expect(verbs).toEqual(['LOGIN', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'UID FETCH', 'UID FETCH', 'LOGOUT']);
      expect(server.commands[1].firstLine).toBe('A2 EXAMINE "INBOX"');
      expect(server.commands[2].firstLine).toBe('A3 UID SEARCH ALL');
      expect(server.commands[3].firstLine).toBe(`A4 UID FETCH 1 (${IMAP_FETCH_DATA_ITEM})`);
      expect(IMAP_FETCH_DATA_ITEM).toBe(`BODY.PEEK[]<0.${IMAP_MAX_MESSAGE_BYTES}>`);
      expect(server.commands[3].firstLine).not.toMatch(/BODY\[\]/);
      expect(server.commands[3].firstLine).toContain('BODY.PEEK[]');

      // credentials were sent as length-delimited IMAP literals, never raw text
      const login = server.commands[0];
      const userLen = Buffer.byteLength('alice@example.com');
      const passLen = Buffer.byteLength('app-password-1');
      expect(login.firstLine).toBe(`A1 LOGIN {${userLen}}`);
      expect(login.literals.map((b) => b.toString('utf8'))).toEqual(['alice@example.com', 'app-password-1']);
      expect(login.raw).toBe(`A1 LOGIN {${userLen}}\r\nalice@example.com {${passLen}}\r\napp-password-1\r\n`);

      // final command is LOGOUT
      expect(server.commands[server.commands.length - 1].firstLine.endsWith(' LOGOUT')).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('never sends any command that could change mailbox state', async () => {
    const messages: ScriptMessage[] = [1, 2, 3, 4].map((uid) => ({
      uid,
      raw: Buffer.from(`Subject: m${uid}\r\n\r\nbody ${uid}\r\n`, 'latin1'),
    }));
    const server = await startFake({ onCommand: inboxScript(messages) });
    try {
      const client = makeClient(server.port);
      const result = await client.listMessages({ limit: 3 });
      expect(result.ok).toBe(true);
      expect(server.commands.length).toBeGreaterThan(0);

      for (const cmd of server.commands) {
        expect(IMAP_ALLOWED_COMMANDS as readonly string[]).toContain(cmd.verb);
        expect(cmd.firstLine).not.toMatch(FORBIDDEN_STATE_COMMAND);
        expect(cmd.raw).not.toMatch(FORBIDDEN_STATE_COMMAND);
      }
      const verbs = server.commands.map((c) => c.verb);
      expect(verbs).toEqual(['LOGIN', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'UID FETCH', 'UID FETCH', 'LOGOUT']);
      // EXAMINE (read-only) is used; SELECT (read-write) never appears
      expect(verbs).not.toContain('SELECT');
      expect(verbs.filter((v) => v === 'EXAMINE')).toHaveLength(1);
      for (const cmd of server.commands.filter((c) => c.verb === 'UID FETCH')) {
        expect(cmd.firstLine).toContain('(BODY.PEEK[]<0.262144>)');
      }
    } finally {
      await server.stop();
    }
  });

  it('keeps hostile user and password as literal data instead of new commands', async () => {
    const user = 'bob@example.com\r\nA9 SELECT "INBOX"\r\n';
    const password = 'p"a (s)s\r\nA8 EXPUNGE\r\n';
    const raw = Buffer.from('Subject: x\r\n\r\nbody\r\n', 'latin1');
    const server = await startFake({ onCommand: inboxScript([{ uid: 7, raw }]) });
    try {
      const client = makeClient(server.port, { user, password });
      const result = await client.listMessages();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toHaveLength(1);
      expect(result.data[0].uid).toBe(7);

      // Exactly the normal five commands: no injected SELECT / EXPUNGE.
      expect(server.commands.map((c) => c.verb)).toEqual(['LOGIN', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'LOGOUT']);
      for (const cmd of server.commands) {
        expect(cmd.firstLine).not.toMatch(/\b(SELECT|EXPUNGE)\b/);
      }
      // Literal payloads arrived verbatim as data.
      const login = server.commands[0];
      expect(login.literals.map((b) => b.toString('utf8'))).toEqual([user, password]);
      expect(login.firstLine).toBe(`A1 LOGIN {${Buffer.byteLength(user)}}`);
      expect(login.raw).toBe(
        `A1 LOGIN {${Buffer.byteLength(user)}}\r\n${user} {${Buffer.byteLength(password)}}\r\n${password}\r\n`
      );
      // The next command is still the plain EXAMINE.
      expect(server.commands[1].firstLine).toBe('A2 EXAMINE "INBOX"');
    } finally {
      await server.stop();
    }
  });

  it('handles responses split into single-byte TLS records and tricky literal bodies', async () => {
    const server = await startFake({
      segment: true,
      onCommand: inboxScript([{ uid: 9, raw: TRICKY_RAW }]),
    });
    try {
      const client = makeClient(server.port);
      const result = await client.listMessages();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toHaveLength(1);
      expect(result.data[0].uid).toBe(9);
      expect(Buffer.from(result.data[0].raw).equals(TRICKY_RAW)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('S421 never attributes an unsolicited literal to another UID',async()=>{
    const server=await startFake({onCommand:inboxScript([{uid:1,raw:Buffer.from('inbox')}],async(cmd,ctx)=>{
      if (cmd.verb!=='UID FETCH') return false;
      await ctx.send('* 2 FETCH (UID 2 BODY[] {3}\r\nold)\r\n'+cmd.tag+' OK FETCH completed\r\n');
      return true;
    })});
    try {
      expect(await makeClient(server.port).listMessages()).toEqual({ok:true,data:[]});
    } finally { await server.stop(); }
  });

  it('skips a message when FETCH returns no literal and keeps going', async () => {
    const raw = Buffer.from('Subject: ok\r\n\r\nbody\r\n', 'latin1');
    const server = await startFake({
      onCommand: inboxScript(
        [{ uid: 1, raw }, { uid: 2, raw }],
        async (cmd, ctx) => {
          if (cmd.verb === 'UID FETCH' && cmd.firstLine.includes(' UID FETCH 1 ')) {
            await ctx.send(`${cmd.tag} OK FETCH completed\r\n`);
            return true;
          }
          return false;
        }
      ),
    });
    try {
      const result = await makeClient(server.port).listMessages();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.map((m) => m.uid)).toEqual([2]);
    } finally {
      await server.stop();
    }
  });

  it('rejects an overlong line with BAD_REPLY', async () => {
    const server = await startFake({
      greeting: `* OK ${'x'.repeat(9000)}`,
      onCommand: () => {
        /* never reached */
      },
    });
    try {
      const client = makeClient(server.port, { timeoutMs: 2000 });
      const result = await client.listMessages();
      expect(result).toEqual({ ok: false, code: 'BAD_REPLY' });
    } finally {
      await server.stop();
    }
  });

  it('rejects a literal larger than maxMessageBytes with TOO_LARGE', async () => {
    const raw = Buffer.alloc(64, 0x41);
    const server = await startFake({
      onCommand: inboxScript([{ uid: 1, raw }]),
    });
    try {
      const client = makeClient(server.port, { maxMessageBytes: 32 });
      const result = await client.listMessages();
      expect(result).toEqual({ ok: false, code: 'TOO_LARGE' });
    } finally {
      await server.stop();
    }
  });

  it('reports BYE from the greeting and mid-conversation', async () => {
    const byeGreeting = await startFake({ greeting: '* BYE service shutting down\r\n' });
    try {
      const res = await makeClient(byeGreeting.port).listMessages();
      expect(res).toEqual({ ok: false, code: 'BYE' });
    } finally {
      await byeGreeting.stop();
    }

    const midBye = await startFake({
      onCommand: inboxScript([], async (cmd, ctx) => {
        if (cmd.verb === 'UID SEARCH') {
          await ctx.send(`* BYE server is going away\r\n${cmd.tag} NO going away\r\n`);
          return true;
        }
        return false;
      }),
    });
    try {
      const res = await makeClient(midBye.port).listMessages();
      expect(res).toEqual({ ok: false, code: 'BYE' });
    } finally {
      await midBye.stop();
    }
  });

  it('times out when the greeting or a reply never arrives', async () => {
    const silent = await startFake({
      greeting: '',
      onCommand: () => {
        /* keep the socket open, never reply */
      },
    });
    try {
      const started = Date.now();
      const res = await makeClient(silent.port, { timeoutMs: 200 }).listMessages();
      expect(res).toEqual({ ok: false, code: 'TIMEOUT' });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await silent.stop();
    }

    const silentLogin = await startFake({
      onCommand: inboxScript([], () => true), // swallow LOGIN (and everything) without replying
    });
    try {
      const res = await makeClient(silentLogin.port, { timeoutMs: 200 }).listMessages();
      expect(res).toEqual({ ok: false, code: 'TIMEOUT' });
    } finally {
      await silentLogin.stop();
    }
  });

  describe('certificate and hostname verification', () => {
    it('fails without a trusted CA (verification cannot be turned off)', async () => {
      const server = await startFake({ onCommand: inboxScript([]) });
      try {
        const client = makeClient(server.port, { ca: undefined, timeoutMs: 2000 });
        const result = await client.listMessages();
        expect(result).toEqual({ ok: false, code: 'CONNECT_FAILED' });
        expect(server.commands).toHaveLength(0);
        expect(server.connections()).toBe(1); // TLS handshake was attempted, then refused
      } finally {
        await server.stop();
      }
    });

    it('fails with an unrelated CA', async () => {
      const server = await startFake({ onCommand: inboxScript([]) });
      try {
        const client = makeClient(server.port, { ca: OTHER_CA, timeoutMs: 2000 });
        const result = await client.listMessages();
        expect(result).toEqual({ ok: false, code: 'CONNECT_FAILED' });
        expect(server.commands).toHaveLength(0);
      } finally {
        await server.stop();
      }
    });

    it('fails when the certificate is trusted but issued for another hostname', async () => {
      const server = await startFake({
        cert: WRONG_HOST_CERT,
        key: WRONG_HOST_KEY,
        onCommand: inboxScript([]),
      });
      try {
        const client = makeClient(server.port, { ca: WRONG_HOST_CERT, timeoutMs: 2000 });
        const result = await client.listMessages();
        expect(result).toEqual({ ok: false, code: 'CONNECT_FAILED' });
        expect(server.commands).toHaveLength(0);
        expect(server.connections()).toBe(1);
      } finally {
        await server.stop();
      }
    });
  });

  describe('server errors and untrusted data', () => {
    it('maps LOGIN NO to AUTH_FAILED without leaking password or server text', async () => {
      const server = await startFake({
        onCommand: inboxScript([], async (cmd, ctx) => {
          if (cmd.verb === 'LOGIN') {
            await ctx.send(`${cmd.tag} NO [AUTHENTICATIONFAILED] Invalid credentials for secretuser\r\n`);
            return true;
          }
          return false;
        }),
      });
      try {
        const result = await makeClient(server.port, { password: 'super-secret-password' }).listMessages();
        expect(result).toEqual({ ok: false, code: 'AUTH_FAILED' });
        const json = JSON.stringify(result);
        expect(json).not.toContain('super-secret-password');
        expect(json).not.toContain('secretuser');
        expect(json).not.toContain('Invalid credentials');
        expect(json).not.toContain('AUTHENTICATIONFAILED');
      } finally {
        await server.stop();
      }
    });

    it('maps EXAMINE NO to MAILBOX_FAILED and UID SEARCH NO to CMD_FAILED', async () => {
      const examineNo = await startFake({
        onCommand: inboxScript([], async (cmd, ctx) => {
          if (cmd.verb === 'EXAMINE') {
            await ctx.send(`${cmd.tag} NO mailbox blocked, contact admin@example.com\r\n`);
            return true;
          }
          return false;
        }),
      });
      try {
        expect(await makeClient(examineNo.port).listMessages()).toEqual({ ok: false, code: 'MAILBOX_FAILED' });
      } finally {
        await examineNo.stop();
      }

      const searchNo = await startFake({
        onCommand: inboxScript([], async (cmd, ctx) => {
          if (cmd.verb === 'UID SEARCH') {
            await ctx.send(`${cmd.tag} NO search refused: internal detail\r\n`);
            return true;
          }
          return false;
        }),
      });
      try {
        const res = await makeClient(searchNo.port).listMessages();
        expect(res).toEqual({ ok: false, code: 'CMD_FAILED' });
        expect(JSON.stringify(res)).not.toContain('internal detail');
      } finally {
        await searchNo.stop();
      }
    });

    it('rejects non-numeric UID SEARCH output with BAD_REPLY', async () => {
      const server = await startFake({
        onCommand: inboxScript([], async (cmd, ctx) => {
          if (cmd.verb === 'UID SEARCH') {
            await ctx.send(`* SEARCH 1 2x 3\r\n${cmd.tag} OK SEARCH completed\r\n`);
            return true;
          }
          return false;
        }),
      });
      try {
        expect(await makeClient(server.port).listMessages()).toEqual({ ok: false, code: 'BAD_REPLY' });
      } finally {
        await server.stop();
      }
    });
  });

  it('lists only the newest 50 by default and honours a smaller limit', async () => {
    const messages: ScriptMessage[] = [];
    for (let uid = 1; uid <= 60; uid++) {
      messages.push({ uid, raw: Buffer.from(`Subject: m${uid}\r\n\r\nb\r\n`, 'latin1') });
    }
    const server = await startFake({ onCommand: inboxScript([...messages].reverse()) });
    try {
      const result = await makeClient(server.port).listMessages();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(IMAP_MAX_LIST).toBe(50);
      expect(result.data).toHaveLength(50);
      expect(result.data.map((m) => m.uid)).toEqual(Array.from({ length: 50 }, (_, i) => i + 11));
      const fetched = server.commands.filter((c) => c.verb === 'UID FETCH');
      expect(fetched).toHaveLength(50);
      for (const cmd of fetched) {
        const uid = Number(/ UID FETCH (\d+) /.exec(`${cmd.firstLine} `)?.[1]);
        expect(uid).toBeGreaterThanOrEqual(11);
      }

      const small = await makeClient(server.port).listMessages({ limit: 2 });
      expect(small.ok).toBe(true);
      if (!small.ok) return;
      expect(small.data.map((m) => m.uid)).toEqual([59, 60]);

      // asking for more than 50 is clamped, never trusted
      const huge = await makeClient(server.port).listMessages({ limit: 500 });
      expect(huge.ok).toBe(true);
      if (!huge.ok) return;
      expect(huge.data).toHaveLength(50);
    } finally {
      await server.stop();
    }
  });

  it('skips LOGIN when the server greets with PREAUTH', async () => {
    const raw = Buffer.from('Subject: p\r\n\r\nbody\r\n', 'latin1');
    const server = await startFake({
      greeting: '* PREAUTH fake ready\r\n',
      onCommand: inboxScript([{ uid: 5, raw }]),
    });
    try {
      const result = await makeClient(server.port).listMessages();
      expect(result.ok).toBe(true);
      expect(server.commands.map((c) => c.verb)).toEqual(['EXAMINE', 'UID SEARCH', 'UID FETCH', 'LOGOUT']);
      expect(server.commands[0].firstLine).toBe('A1 EXAMINE "INBOX"');
    } finally {
      await server.stop();
    }
  });

  it('rejects invalid input without opening any connection', async () => {
    let connectCalls = 0;
    const countingConnect = (options: nodeTls.ConnectionOptions): nodeTls.TLSSocket => {
      connectCalls += 1;
      return nodeTls.connect({ ...options, host: '127.0.0.1', port: 1 });
    };
    const badOptionSets: Array<Partial<ImapClientOptions>> = [
      { host: '' },
      { host: ' localhost' },
      { host: 'localhost ' },
      { host: 'bad host' },
      { host: 'http://localhost' },
      { host: 'a'.repeat(254) },
      { user: '' },
      { user: 'u'.repeat(1025) },
      { user: 'u\u0000x' },
      { password: '' },
      { password: 'p'.repeat(1025) },
      { password: 'p\u0000x' },
      { timeoutMs: 0 },
      { timeoutMs: -5 },
      { timeoutMs: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
    ];
    for (const overrides of badOptionSets) {
      const client = createImapClient({
        host: 'localhost',
        user: 'alice@example.com',
        password: 'ok-password',
        tlsConnect: countingConnect,
        ...overrides,
      });
      const res: ImapResult<ImapMessage[]> = await client.listMessages();
      expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }
    const valid = createImapClient({
      host: 'localhost',
      user: 'alice@example.com',
      password: 'ok-password',
      tlsConnect: countingConnect,
    });
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await valid.listMessages({ limit })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    }
    expect(connectCalls).toBe(0);
    expect(IMAP_TIMEOUT_MS).toBe(20_000);
  });

  it('closes the socket even when the command fails', async () => {
    const server = await startFake({
      onCommand: inboxScript([], async (cmd, ctx) => {
        if (cmd.verb === 'EXAMINE') {
          await ctx.send(`${cmd.tag} NO nope\r\n`);
          return true;
        }
        return false;
      }),
    });
    try {
      const res = await makeClient(server.port).listMessages();
      expect(res).toEqual({ ok: false, code: 'MAILBOX_FAILED' });
      const deadline = Date.now() + 1500;
      while (server.closed() < 1 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      expect(server.closed()).toBeGreaterThanOrEqual(1);
    } finally {
      await server.stop();
    }
  });
});
