import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createHelperClient,
  type HelperChild,
  type HelperRequest,
  type HelperSpawn,
  type HelperSpawnOptions,
} from '../../src/main/control/helperClient';
import {
  HELPER_BOOTSTRAP,
  helperScriptLine,
  isSensitiveWindow,
  MAX_LINE_BYTES,
  MAX_REQUEST_MS,
  sanitizeLook,
  sanitizeWindows,
  WINDOWS_HELPER_SCRIPT,
  WINDOWS_POWERSHELL,
} from '../../src/main/control/windowsHelper';

class FakeStdin extends EventEmitter {
  written: string[] = [];
  mode: 'ok' | 'throw' | 'callback' = 'ok';
  write(chunk: string, callback?: (error?: Error | null) => void): boolean {
    if (this.mode === 'throw') throw new Error('write refused');
    if (this.mode === 'callback') {
      callback?.(new Error('write refused'));
      return false;
    }
    this.written.push(chunk);
    callback?.(null);
    return true;
  }
}

class FakeOutput extends EventEmitter {
  setEncoding(_encoding: string): this {
    return this;
  }
  send(chunk: string): void {
    this.emit('data', chunk);
  }
}

interface FakeChild extends EventEmitter {
  stdin: FakeStdin;
  stdout: FakeOutput;
  stderr: FakeOutput;
  killCount: number;
  kill(): void;
}

const makeChild = (): FakeChild => {
  const child = new EventEmitter() as unknown as FakeChild;
  child.stdin = new FakeStdin();
  child.stdout = new FakeOutput();
  child.stderr = new FakeOutput();
  child.killCount = 0;
  child.kill = () => {
    child.killCount += 1;
    child.emit('exit', 1, null);
  };
  return child;
};

const makeSpawn = (setup?: (child: FakeChild) => void) => {
  const children: FakeChild[] = [];
  const calls: Array<{ program: string; args: readonly string[]; options: HelperSpawnOptions }> = [];
  const spawn: HelperSpawn = (program, args, options) => {
    calls.push({ program, args, options });
    const child = makeChild();
    setup?.(child);
    children.push(child);
    return child as unknown as HelperChild;
  };
  return { spawn, children, calls };
};

const stamp = '638412345678900011';
const id101 = { stamp, hwnd: '101', pid: 12 };
const id202 = { stamp, hwnd: '202', pid: 13 };
const id303 = { stamp, hwnd: '303', pid: 14 };
const id404 = { stamp, hwnd: '404', pid: 15 };
const id505 = { stamp, hwnd: '505', pid: 16 };
const id606 = { stamp, hwnd: '606', pid: 17 };

const window101 = { stamp, hwnd: '101', title: 'Notes', program: 'notepad.exe', pid: 12, minimized: false };

const windowsRequest = (overrides: Record<string, unknown> = {}): HelperRequest => ({
  requestId: 'req-1',
  deadline: Date.now() + 500,
  allowed: [id101],
  op: 'windows',
  ...overrides,
});

const lookRequest = (overrides: Record<string, unknown> = {}): HelperRequest => ({
  requestId: 'req-look',
  deadline: Date.now() + 500,
  allowed: [id101],
  op: 'look',
  target: id101,
  ...overrides,
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

describe('windowsHelper fixed entry, script and bootstrap', () => {
  it('uses the absolute Windows PowerShell entry, never PATH', () => {
    expect(path.win32.isAbsolute(WINDOWS_POWERSHELL)).toBe(true);
    expect(path.win32.basename(WINDOWS_POWERSHELL)).toBe('powershell.exe');
    expect(WINDOWS_POWERSHELL).toMatch(/System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  });

  it('keeps the fixed script read-only and only offers windows and look', () => {
    const ops = [...WINDOWS_HELPER_SCRIPT.matchAll(/^\s*'([a-z]+)'\s*\{/gm)].map((match) => match[1]);
    expect(ops.sort()).toEqual(['look', 'windows']);
    for (const banned of [
      'CopyFromScreen',
      'Clipboard',
      'SendInput',
      'SetCursorPos',
      'GetCursorPos',
      'SetForegroundWindow',
      'BringWindowToTop',
      'ShowWindow',
      'AttachThreadInput',
      'ProcessStartInfo',
      'Process.Start',
      'ValuePattern',
      'GetForegroundWindow',
      'FocusedElement',
    ])
      expect(WINDOWS_HELPER_SCRIPT, banned).not.toContain(banned);
    expect(WINDOWS_HELPER_SCRIPT).toContain('IsPassword');
    expect(WINDOWS_HELPER_SCRIPT).toContain('EnumWindows');
    expect(WINDOWS_HELPER_SCRIPT).toContain('.ToArray()');
    expect(WINDOWS_HELPER_SCRIPT).toContain('ValidHwnd');
    expect(WINDOWS_HELPER_SCRIPT).toContain('IsWindowVisible');
    expect(WINDOWS_HELPER_SCRIPT).toContain('BadProgram(');
    expect(WINDOWS_HELPER_SCRIPT).toContain('Sensitive(');
    expect(WINDOWS_HELPER_SCRIPT).toContain('[Desk]::Look(');
    expect(WINDOWS_HELPER_SCRIPT).not.toContain('Exception.Message');
    expect(WINDOWS_HELPER_SCRIPT).not.toContain('$_.Exception');
  });

  it('rejects whitespace titles and re-checks identity before re-reading program and title', () => {
    expect(WINDOWS_HELPER_SCRIPT).toContain('string.IsNullOrWhiteSpace(title)');
    expect(WINDOWS_HELPER_SCRIPT).toContain('string.IsNullOrWhiteSpace(title2)');
    expect(WINDOWS_HELPER_SCRIPT).not.toContain('title.Length == 0');
    expect(WINDOWS_HELPER_SCRIPT).not.toContain('title2.Length == 0');
    const look = WINDOWS_HELPER_SCRIPT.slice(WINDOWS_HELPER_SCRIPT.indexOf('public static LookResult Look('));
    const afterControls = look.slice(look.indexOf('controls = Controls(h, limit, budgetMs)'));
    const pidCheck = afterControls.indexOf('if (pid2 != pid || HandleText(h) != targetHwnd) return null;');
    const programRead = afterControls.indexOf('string program2 = Program(pid2);');
    const programCheck = afterControls.indexOf('if (program2 != program) return null;');
    const titleRead = afterControls.indexOf('string title2 = Title(h);');
    expect(look.indexOf('ControlIdentity.Matches(h,pid,stamp)')).toBeGreaterThan(-1);
    expect(look.indexOf('ControlIdentity.Matches(h,pid,stamp)')).toBeLessThan(look.indexOf('controls = Controls('));
    expect(afterControls.indexOf('ControlIdentity.Matches(h,pid2,stamp)')).toBeGreaterThan(pidCheck);
    expect(pidCheck).toBeGreaterThan(-1);
    expect(programRead).toBeGreaterThan(pidCheck);
    expect(programCheck).toBeGreaterThan(programRead);
    expect(titleRead).toBeGreaterThan(programCheck);
  });

  it('hands the fixed script over as one base64 line within the 64 KiB limit', () => {
    const encoded = helperScriptLine();
    expect(encoded).toBeDefined();
    expect(encoded).toBe(`${Buffer.from(WINDOWS_HELPER_SCRIPT, 'utf8').toString('base64')}\n`);
    expect(Buffer.byteLength(encoded as string, 'utf8')).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(Buffer.from((encoded as string).trim(), 'base64').toString('utf8')).toBe(WINDOWS_HELPER_SCRIPT);
    expect(helperScriptLine('x'.repeat(MAX_LINE_BYTES))).toBeUndefined();
  });

  it('bootstrap reads the script from stdin and never splices request input into it', () => {
    expect(HELPER_BOOTSTRAP).toContain('$rd.ReadLine()');
    expect(HELPER_BOOTSTRAP).toContain('FromBase64String');
    expect(HELPER_BOOTSTRAP).toContain('[scriptblock]::Create');
    expect(HELPER_BOOTSTRAP).toContain('$rd $wr');
    expect(HELPER_BOOTSTRAP).not.toContain('req-');
  });
});

describe('helperClient framing and fixed launch', () => {
  it('starts the fixed PowerShell hidden with pipes and no shell, and sends the fixed script first', async () => {
    const { spawn, children, calls } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const req = windowsRequest();
    const pending = client.request(req);
    expect(calls).toHaveLength(1);
    expect(calls[0].program).toBe(WINDOWS_POWERSHELL);
    expect(calls[0].args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      HELPER_BOOTSTRAP,
    ]);
    expect(calls[0].args).not.toContain('-ExecutionPolicy');
    expect(calls[0].args.join(' ')).not.toContain('Bypass');
    expect(calls[0].args).not.toContain('-File');
    expect(calls[0].options).toEqual({ windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const child = children[0];
    expect(child.stdin.written).toHaveLength(1);
    expect(child.stdin.written[0]).toBe(helperScriptLine());
    expect(child.stdin.written[0]).not.toContain('req-1');
    child.stdout.send('{"ready":true}\n');
    expect(child.stdin.written).toHaveLength(2);
    const wire = JSON.parse(child.stdin.written[1]) as Record<string, unknown>;
    expect(Object.keys(wire).sort()).toEqual(['allowed', 'deadline', 'id', 'op']);
    expect(wire).toEqual({ id: 'req-1', op: 'windows', deadline: req.deadline, allowed: [id101] });
    child.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
    await expect(pending).resolves.toEqual({ ok: true, op: 'windows', windows: [window101] });
  });

  it("sends only the target, op, deadline and this request's allowed identities for look", async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(lookRequest());
    const child = children[0];
    expect(child.stdin.written).toHaveLength(1);
    child.stdout.send('{"ready":true}\n');
    expect(child.stdin.written).toHaveLength(2);
    const wire = JSON.parse(child.stdin.written[1]) as Record<string, unknown>;
    expect(Object.keys(wire).sort()).toEqual(['allowed', 'deadline', 'id', 'op', 'target']);
    expect(wire.op).toBe('look');
    expect(wire.target).toEqual(id101);
    expect(wire.allowed).toEqual([id101]);
    expect(JSON.stringify(wire)).not.toContain('script');
    child.stdout.send(line({ id: 'req-look', ok: true, window: window101, controls: [] }));
    await expect(pending).resolves.toEqual({ ok: true, op: 'look', window: window101, controls: [] });
  });

  it('caps the wire deadline at start + 3000 ms when the authorization lasts longer', async () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: start + 60_000 }));
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      const wire = JSON.parse(child.stdin.written[1]) as { deadline: number };
      expect(wire.deadline).toBe(start + MAX_REQUEST_MS);
      child.stdout.send(line({ id: 'req-1', ok: true, windows: [] }));
      await expect(pending).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reassembles ready and replies split across chunks', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"rea');
    child.stdout.send('dy":true}');
    expect(child.stdin.written).toHaveLength(1);
    child.stdout.send('\n');
    expect(child.stdin.written).toHaveLength(2);
    child.stdout.send('{"id":"req-1","ok":true,"win');
    child.stdout.send('dows":[]}\r\n');
    await expect(pending).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
  });

  it('handles blank lines between messages', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('\n\n{"ready":true}\n\n');
    child.stdout.send(`\n${line({ id: 'req-1', ok: true, windows: [] })}`);
    await expect(pending).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
  });

  it('reuses a ready helper for the next request without spawning again', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const first = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(line({ id: 'req-1', ok: true, windows: [] }));
    await expect(first).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
    const second = client.request(windowsRequest({ requestId: 'req-2' }));
    expect(children).toHaveLength(1);
    expect(child.stdin.written).toHaveLength(3);
    child.stdout.send(line({ id: 'req-2', ok: true, windows: [window101] }));
    await expect(second).resolves.toEqual({ ok: true, op: 'windows', windows: [window101] });
  });

  it('closes the helper on invalid JSON and ends the wait', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send('not json\n');
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(child.killCount).toBe(1);
  });

  it('closes the helper on a reply with a wrong request id', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(line({ id: 'other', ok: true, windows: [] }));
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(child.killCount).toBeGreaterThan(0);
  });

  it('closes the helper when a pipe or stream breaks before answering', async () => {
    const breaks: Array<[string, (child: FakeChild) => void]> = [
      ['child exit', (child) => child.emit('exit', 1, null)],
      ['child error', (child) => child.emit('error', new Error('spawn failed'))],
      ['stdin error', (child) => child.stdin.emit('error', new Error('EPIPE'))],
      ['stdin close', (child) => child.stdin.emit('close')],
      ['stdout error', (child) => child.stdout.emit('error', new Error('read failed'))],
      ['stdout end', (child) => child.stdout.emit('end')],
      ['stdout close', (child) => child.stdout.emit('close')],
      ['stderr error', (child) => child.stderr.emit('error', new Error('stderr failed'))],
    ];
    for (const [label, breakIt] of breaks) {
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest());
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      breakIt(child);
      await expect(pending, label).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(child.killCount, label).toBe(1);
    }
  });

  it('ends the pending request once even when several pipe events arrive late', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    let count = 0;
    const result = pending.then((value) => {
      count += 1;
      return value;
    });
    child.stdout.emit('error', new Error('boom'));
    child.stdout.emit('end');
    child.stdout.emit('close');
    child.stdin.emit('error', new Error('EPIPE'));
    child.stdin.emit('close');
    child.stderr.emit('error', new Error('stderr'));
    child.emit('exit', 1, null);
    child.emit('error', new Error('late'));
    child.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
    await expect(result).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(count).toBe(1);
    expect(child.killCount).toBe(1);
  });

  it('consumes stderr without printing it', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest());
      const child = children[0];
      expect(child.stderr.listenerCount('data')).toBeGreaterThan(0);
      child.stderr.send('secret helper diagnostic');
      child.stdout.send('{"ready":true}\n');
      child.stderr.send('more noise');
      child.stdout.send(line({ id: 'req-1', ok: true, windows: [] }));
      await expect(pending).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('closes the helper on an oversized line, complete or still unterminated', async () => {
    const a = makeSpawn();
    const clientA = createHelperClient({ spawn: a.spawn, stillWanted: () => true });
    const pendingA = clientA.request(windowsRequest());
    a.children[0].stdout.send('{"ready":true}\n');
    a.children[0].stdout.send('x'.repeat(MAX_LINE_BYTES + 1));
    await expect(pendingA).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(a.children[0].killCount).toBe(1);

    const b = makeSpawn();
    const clientB = createHelperClient({ spawn: b.spawn, stillWanted: () => true });
    const pendingB = clientB.request(windowsRequest());
    b.children[0].stdout.send('{"ready":true}\n');
    b.children[0].stdout.send(`${' '.repeat(MAX_LINE_BYTES + 1)}\n`);
    await expect(pendingB).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(b.children[0].killCount).toBe(1);
  });

  it('ignores a late reply from an old helper process', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const first = client.request(windowsRequest({ deadline: Date.now() + 25 }));
    const oldChild = children[0];
    oldChild.stdout.send('{"ready":true}\n');
    await expect(first).resolves.toEqual({ ok: false, code: 'STALE' });
    expect(oldChild.killCount).toBe(1);

    const second = client.request(windowsRequest({ requestId: 'req-1' }));
    expect(children).toHaveLength(2);
    const newChild = children[1];
    newChild.stdout.send('{"ready":true}\n');
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    oldChild.stdout.send(line({ id: 'req-1', ok: true, windows: [{ ...window101, title: 'stale' }] }));
    await Promise.resolve();
    expect(settled).toBe(false);
    newChild.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
    await expect(second).resolves.toEqual({ ok: true, op: 'windows', windows: [window101] });
  });

  it.each([
    ['expired', 'STALE'],
    ['denied', 'DENIED'],
    ['unexpected text', 'UNAVAILABLE'],
  ])('maps helper refusal %s to %s without killing it', async (error, code) => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(lookRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(line({ id: 'req-look', ok: false, error }));
    const result = await pending;
    expect(result).toEqual({ ok: false, code });
    expect(JSON.stringify(result)).not.toContain('unexpected text');
    expect(child.killCount).toBe(0);
  });
});

describe('helperClient refusal before the pipe', () => {
  it('rejects malformed or unknown requests without spawning', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const bad: unknown[] = [
      null,
      'windows',
      windowsRequest({ op: 'click' }),
      windowsRequest({ op: 'type' }),
      windowsRequest({ op: 'keys' }),
      windowsRequest({ op: 'open' }),
      windowsRequest({ script: 'whoami' }),
      windowsRequest({ requestId: '' }),
      windowsRequest({ requestId: 'a\u0007b' }),
      windowsRequest({ requestId: 'x'.repeat(200) }),
      windowsRequest({ deadline: Number.NaN }),
      windowsRequest({ deadline: 'tomorrow' }),
      windowsRequest({ deadline: 0 }),
      windowsRequest({ allowed: '101' }),
      windowsRequest({ allowed: [{hwnd:'101',pid:12}] }),
      windowsRequest({ allowed: [{...id101,stamp:Number(stamp)}] }),
      windowsRequest({ allowed: [id101,{...id101,stamp:'638412345678900012'}] }),
      windowsRequest({ allowed: [101] }),
      windowsRequest({ allowed: [{ hwnd: '101' }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: 12, extra: 1 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '0', pid: 12 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '0101', pid: 12 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '123456789012345678901', pid: 12 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '18446744073709551616', pid: 12 }] }),
      windowsRequest({ allowed: [{ hwnd: '-101', pid: 12 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: 0 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: -1 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: 1.5 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: 2147483648 }] }),
      windowsRequest({ allowed: [{ stamp, hwnd: '101', pid: '12' }] }),
      windowsRequest({
        allowed: [
          { stamp, hwnd: '101', pid: 12 },
          { stamp, hwnd: '101', pid: 13 },
        ],
      }),
      lookRequest({ target: undefined }),
      lookRequest({ target: '101' }),
      lookRequest({ target: { stamp, hwnd: '0101', pid: 12 } }),
      lookRequest({ target: { stamp, hwnd: '101', pid: 0 } }),
      lookRequest({ target: { stamp, hwnd: '101', pid: 12, extra: true } }),
    ];
    for (const request of bad) {
      await expect(client.request(request as HelperRequest), JSON.stringify(request)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(children).toHaveLength(0);
  });

  it('refuses without authorization, an empty scope or an out-of-scope target', async () => {
    const a = makeSpawn();
    const denied = createHelperClient({ spawn: a.spawn, stillWanted: () => false });
    await expect(denied.request(windowsRequest())).resolves.toEqual({ ok: false, code: 'DENIED' });
    expect(a.children).toHaveLength(0);

    const b = makeSpawn();
    const client = createHelperClient({ spawn: b.spawn, stillWanted: () => true });
    await expect(client.request(windowsRequest({ allowed: [] }))).resolves.toEqual({ ok: false, code: 'DENIED' });
    await expect(client.request(lookRequest({ allowed: [] }))).resolves.toEqual({ ok: false, code: 'DENIED' });
    await expect(client.request(lookRequest({ allowed: [id101], target: id202 }))).resolves.toEqual({
      ok: false,
      code: 'DENIED',
    });
    await expect(
      client.request(lookRequest({ allowed: [id101], target: { stamp, hwnd: '101', pid: 99 } }))
    ).resolves.toEqual({ ok: false, code: 'DENIED' });
    expect(b.children).toHaveLength(0);
  });

  it('refuses an already expired request without spawning', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    await expect(client.request(windowsRequest({ deadline: Date.now() - 1 }))).resolves.toEqual({
      ok: false,
      code: 'STALE',
    });
    expect(children).toHaveLength(0);
  });

  it('returns BUSY for a parallel request and never writes it', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const first = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    expect(child.stdin.written).toHaveLength(2);
    await expect(client.request(windowsRequest({ requestId: 'req-2' }))).resolves.toEqual({
      ok: false,
      code: 'BUSY',
    });
    expect(child.stdin.written).toHaveLength(2);
    expect(children).toHaveLength(1);
    child.stdout.send(line({ id: 'req-1', ok: true, windows: [] }));
    await expect(first).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
  });

  it('denies before writing the script when authorization is gone at spawn time', async () => {
    let ok = true;
    const { spawn, children } = makeSpawn(() => {
      ok = false;
    });
    const client = createHelperClient({ spawn, stillWanted: () => ok });
    const pending = client.request(windowsRequest());
    expect(children).toHaveLength(1);
    expect(children[0].stdin.written).toHaveLength(0);
    await expect(pending).resolves.toEqual({ ok: false, code: 'DENIED' });
    expect(children[0].killCount).toBe(1);
  });

  it('denies before writing the request when authorization is withdrawn while starting', async () => {
    let ok = true;
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => ok });
    const pending = client.request(windowsRequest());
    const child = children[0];
    expect(child.stdin.written).toEqual([helperScriptLine()]);
    ok = false;
    child.stdout.send('{"ready":true}\n');
    await expect(pending).resolves.toEqual({ ok: false, code: 'DENIED' });
    expect(child.stdin.written).toEqual([helperScriptLine()]);
    expect(child.killCount).toBe(1);
  });
});

describe('helperClient cancellation, expiry and stop', () => {
  it('drops a reply that is no longer wanted when it arrives', async () => {
    const { spawn, children } = makeSpawn();
    let ok = true;
    const client = createHelperClient({ spawn, stillWanted: () => ok });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    ok = false;
    child.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(child.killCount).toBe(1);
  });

  it('ends the wait with STALE when the authorization deadline passes first', async () => {
    vi.useFakeTimers();
    try {
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: Date.now() + 25 }));
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(24);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: false, code: 'STALE' });
      expect(child.killCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a single request at three seconds even with a later deadline', async () => {
    vi.useFakeTimers();
    try {
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: Date.now() + 60_000 }));
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(MAX_REQUEST_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
      expect(child.killCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to write when system time alone jumps past the 3 s cap before ready', async () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: start + 60_000 }));
      const child = children[0];
      expect(child.stdin.written).toHaveLength(1);
      vi.setSystemTime(start + MAX_REQUEST_MS);
      child.stdout.send('{"ready":true}\n');
      await expect(pending).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
      expect(child.stdin.written).toHaveLength(1);
      expect(child.killCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a reply when system time alone jumps past the deadline without firing timers', async () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: start + 1500 }));
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      const wire = JSON.parse(child.stdin.written[1]) as { deadline: number };
      expect(wire.deadline).toBe(start + 1500);
      vi.setSystemTime(start + 1500);
      child.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
      await expect(pending).resolves.toEqual({ ok: false, code: 'STALE' });
      expect(child.killCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a late reply when system time alone jumps past the 3 s cap', async () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(windowsRequest({ deadline: start + 60_000 }));
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      vi.setSystemTime(start + MAX_REQUEST_MS);
      child.stdout.send(line({ id: 'req-1', ok: true, windows: [window101] }));
      await expect(pending).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
      expect(child.killCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a waiting request, kills the helper once and ignores a repeated stop', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    client.stop();
    client.stop();
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(child.killCount).toBe(1);
  });

  it('stops a starting request before ready and ignores a repeated stop', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    client.stop();
    client.stop();
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(child.killCount).toBe(1);
  });

  it('starts a fresh helper after stop without reusing the killed one', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const first = client.request(windowsRequest());
    children[0].stdout.send('{"ready":true}\n');
    children[0].stdout.send(line({ id: 'req-1', ok: true, windows: [] }));
    await expect(first).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
    client.stop();
    client.stop();
    expect(children[0].killCount).toBe(1);
    const second = client.request(windowsRequest({ requestId: 'req-2' }));
    expect(children).toHaveLength(2);
    expect(children[1].stdin.written[0]).toBe(helperScriptLine());
    children[1].stdout.send('{"ready":true}\n');
    children[1].stdout.send(line({ id: 'req-2', ok: true, windows: [] }));
    await expect(second).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
  });
});

describe('helperClient write refusal', () => {
  it('ends the wait and closes the helper when writing the script line throws', async () => {
    const { spawn, children } = makeSpawn((child) => {
      child.stdin.mode = 'throw';
    });
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(children[0].stdin.written).toHaveLength(0);
    expect(children[0].killCount).toBe(1);
  });

  it('ends the wait and closes the helper when the script line write reports an error', async () => {
    const { spawn, children } = makeSpawn((child) => {
      child.stdin.mode = 'callback';
    });
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(children[0].stdin.written).toHaveLength(0);
    expect(children[0].killCount).toBe(1);
  });

  it('ends the wait and closes the helper when writing the request line throws', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    expect(child.stdin.written).toEqual([helperScriptLine()]);
    child.stdin.mode = 'throw';
    child.stdout.send('{"ready":true}\n');
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(child.stdin.written).toEqual([helperScriptLine()]);
    expect(child.killCount).toBe(1);
  });

  it('ends the wait and closes the helper when the request line write reports an error', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest());
    const child = children[0];
    child.stdin.mode = 'callback';
    child.stdout.send('{"ready":true}\n');
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(child.stdin.written).toEqual([helperScriptLine()]);
    expect(child.killCount).toBe(1);
  });
});

describe('helperClient scope, titles and password filter', () => {
  it('keeps only allowed identities, blocks recycled handles and sensitive windows, and drops extra fields', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(windowsRequest({ allowed: [id101, id303, id404, id505, id606] }));
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(
      line({
        id: 'req-1',
        ok: true,
        windows: [
          { ...window101, value: 'top secret', extra: true },
          { stamp, hwnd: '202', title: 'Out of scope', program: 'chrome.exe', pid: 13, minimized: false },
          { stamp, hwnd: '101', title: 'Reused handle', program: 'notepad.exe', pid: 99, minimized: false },
          { stamp, hwnd: '303', title: 'Online Banking - payment', program: 'chrome.exe', pid: 14, minimized: false },
          { stamp, hwnd: '404', title: 'Tellurion', program: 'Tellurion.exe', pid: 15, minimized: false },
          { stamp, hwnd: '505', title: 'User Account Control', program: 'consent.exe', pid: 16, minimized: false },
          { stamp, hwnd: '606', title: '密码管理', program: 'notepad.exe', pid: 17, minimized: false },
          { ...window101, title: 'Duplicate' },
        ],
      })
    );
    const result = await pending;
    expect(result).toEqual({ ok: true, op: 'windows', windows: [window101] });
    const text = JSON.stringify(result);
    expect(text).not.toContain('top secret');
    expect(text).not.toContain('Banking');
    expect(text).not.toContain('Reused');
    expect(text).not.toContain('Duplicate');
  });

  it('drops password controls, values and extra fields from a look reply', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const pending = client.request(lookRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(
      line({
        id: 'req-look',
        ok: true,
        window: window101,
        controls: [
          { role: 'button', name: 'Save', x: 1, y: 2, w: 30, h: 10 },
          { role: 'textbox', name: 'hunter2', password: true, x: 5, y: 6, w: 70, h: 8 },
          { role: 'edit', name: 'Notes', x: 5, y: 6, w: 70, h: 8, value: 'top secret', extra: true },
          { role: 'textbox', name: 'line1\nline2', x: 9, y: 9, w: 1, h: 1 },
        ],
      })
    );
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      op: 'look',
      window: window101,
      controls: [
        { role: 'button', name: 'Save', x: 1, y: 2, w: 30, h: 10 },
        { role: 'edit', name: 'Notes', x: 5, y: 6, w: 70, h: 8 },
        { role: 'textbox', name: 'line1 line2', x: 9, y: 9, w: 1, h: 1 },
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('top secret');
    expect(text).not.toContain('password');
  });

  it('refuses a look on a sensitive window without killing the helper and keeps it reusable', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    await expect(client.request(lookRequest({target:{...id101,stamp:'638412345678900012'}}))).resolves.toEqual({ok:false,code:'DENIED'});
    expect(children).toHaveLength(0);
    const denied = client.request(lookRequest({ allowed: [id303], target: id303 }));
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(
      line({
        id: 'req-look',
        ok: true,
        window: { stamp, hwnd: '303', title: 'Online Banking - 付款', program: 'chrome.exe', pid: 14, minimized: false },
        controls: [{ role: 'button', name: 'Pay now', x: 1, y: 1, w: 5, h: 5 }],
      })
    );
    const result = await denied;
    expect(result).toEqual({ ok: false, code: 'DENIED' });
    expect(JSON.stringify(result)).not.toContain('Pay now');
    expect(child.killCount).toBe(0);

    const again = client.request(windowsRequest({ requestId: 'req-2' }));
    expect(children).toHaveLength(1);
    expect(child.stdin.written).toHaveLength(3);
    child.stdout.send(line({ id: 'req-2', ok: true, windows: [] }));
    await expect(again).resolves.toEqual({ ok: true, op: 'windows', windows: [] });
  });

  it('denies a whitespace-titled look without killing the helper and drops whitespace-titled windows', async () => {
    const { spawn, children } = makeSpawn();
    const client = createHelperClient({ spawn, stillWanted: () => true });
    const denied = client.request(lookRequest());
    const child = children[0];
    child.stdout.send('{"ready":true}\n');
    child.stdout.send(
      line({
        id: 'req-look',
        ok: true,
        window: { ...window101, title: ' \t  ' },
        controls: [{ role: 'button', name: 'Save', x: 1, y: 2, w: 30, h: 10 }],
      })
    );
    const result = await denied;
    expect(result).toEqual({ ok: false, code: 'DENIED' });
    expect(JSON.stringify(result)).not.toContain('Save');
    expect(child.killCount).toBe(0);

    const again = client.request(windowsRequest({ requestId: 'req-2' }));
    expect(children).toHaveLength(1);
    expect(child.stdin.written).toHaveLength(3);
    child.stdout.send(
      line({
        id: 'req-2',
        ok: true,
        windows: [{ ...window101, title: '   \t ' }, window101],
      })
    );
    await expect(again).resolves.toEqual({ ok: true, op: 'windows', windows: [window101] });
  });

  it('closes the helper when a look reply is for another handle, another pid or malformed', async () => {
    const cases: Array<{ label: string; reply: unknown; request: HelperRequest }> = [
      {
        label: 'other handle',
        request: lookRequest(),
        reply: { id: 'req-look', ok: true, window: { ...window101, hwnd: '202' }, controls: [] },
      },
      {
        label: 'reused handle with another pid',
        request: lookRequest(),
        reply: { id: 'req-look', ok: true, window: { ...window101, pid: 99 }, controls: [] },
      },
      {
        label: 'malformed controls',
        request: lookRequest(),
        reply: {
          id: 'req-look',
          ok: true,
          window: window101,
          controls: [{ role: 'button', name: 'Ok', x: 1, y: 2, w: 3 }],
        },
      },
      {
        label: 'malformed windows',
        request: windowsRequest(),
        reply: { id: 'req-1', ok: true, windows: 'not a list' },
      },
    ];
    for (const { label, reply, request } of cases) {
      const { spawn, children } = makeSpawn();
      const client = createHelperClient({ spawn, stillWanted: () => true });
      const pending = client.request(request);
      const child = children[0];
      child.stdout.send('{"ready":true}\n');
      child.stdout.send(line(reply));
      await expect(pending, label).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(child.killCount, label).toBe(1);
    }
  });

  it('filters sensitive windows and validates identities in the pure helpers', () => {
    expect(isSensitiveWindow({ title: 'Invoice', program: 'excel.exe' })).toBe(false);
    expect(isSensitiveWindow({ title: '', program: '' })).toBe(true);
    expect(isSensitiveWindow({ title: '   ', program: 'notepad.exe' })).toBe(true);
    expect(isSensitiveWindow({ title: '\t\n', program: 'notepad.exe' })).toBe(true);
    expect(isSensitiveWindow({ title: 'Notes', program: '   ' })).toBe(true);
    expect(isSensitiveWindow({ title: 'Enter password', program: 'chrome.exe' })).toBe(true);
    expect(isSensitiveWindow({ title: 'Whatever', program: 'aionui.exe' })).toBe(true);
    expect(isSensitiveWindow({ title: 'Settings', program: 'tellurion.exe' })).toBe(true);
    const scope = new Map([['101',id101]]);
    const recycled = {...window101,stamp:'638412345678900012'};
    expect(sanitizeLook(recycled,[],id101,scope)).toBeUndefined();
    expect(sanitizeLook(window101,[],recycled,scope)).toBeUndefined();
    expect(sanitizeWindows([recycled],scope)).toEqual([]);
    expect(sanitizeWindows({}, scope)).toBeUndefined();
    expect(sanitizeWindows([{ hwnd: 'bad' }], scope)).toBeUndefined();
    expect(sanitizeWindows([window101, { ...window101, pid: 99 }], scope)).toEqual([window101]);
    expect(sanitizeLook(window101, {}, id101, scope)).toBeUndefined();
    expect(sanitizeLook(window101, [], id101, new Map())).toBeUndefined();
    expect(sanitizeLook({ ...window101, pid: 99 }, [], id101, scope)).toBeUndefined();
    expect(sanitizeLook(window101, [{ role: 'button', name: 'Ok', x: 1, y: 2, w: 3 }], id101, scope)).toBeUndefined();
  });
});
