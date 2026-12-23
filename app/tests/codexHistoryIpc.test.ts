// @vitest-environment node
// S424: codexHistory:get / codexHistory:set — sender, argument count, fixed partner, shared file.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('electron', () => ({ ipcMain: {}, app: { getPath: () => 'C:\\unused-user-data' } }));

import { registerCodexHistoryIpc } from '../src/main/codexHistory/ipc';
import { createCodexHistorySettingsStore } from '../src/main/codexHistory/settings';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const win = {} as BrowserWindow;
let dir = '';
let handlers: Map<string, Handler>;
let controller: { dispose(): void };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tellurion-codex-history-ipc-'));
  handlers = new Map();
  controller = registerCodexHistoryIpc(() => win, {
    userDataPath: dir,
    ipcMain: {
      handle: (channel: string, fn: Handler) => void handlers.set(channel, fn),
      removeHandler: (channel: string) => void handlers.delete(channel),
    } as never,
    senderIs: (event) => (event as unknown) === win,
  });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const call = (name: 'get' | 'set', event: unknown, ...args: unknown[]) =>
  handlers.get(`codexHistory:${name}`)!(event, ...args);

describe('S424 Codex history IPC', () => {
  it('starts as off and writes the file the service reads for the codex partner', async () => {
    expect(await call('get', win)).toEqual({ ok: true, mode: 'off' });
    expect(await call('set', win, 'task')).toEqual({ ok: true, mode: 'task' });
    expect(await createCodexHistorySettingsStore({ userDataPath: dir }).all()).toEqual({ codex: 'task' });
    expect(await call('get', win)).toEqual({ ok: true, mode: 'task' });
    expect(await call('set', win, 'off')).toEqual({ ok: true, mode: 'off' });
    expect(await call('get', win)).toEqual({ ok: true, mode: 'off' });
  });

  it('refuses other senders, wrong counts and unknown values without writing', async () => {
    expect(await call('get', {})).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await call('set', {}, 'team')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await call('get', win, 'codex')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('set', win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('set', win, 'other', 'team')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('set', win, true)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('get', win)).toEqual({ ok: true, mode: 'off' });
  });

  it('removes both handlers on dispose', () => {
    expect([...handlers.keys()].sort()).toEqual(['codexHistory:get', 'codexHistory:set']);
    controller.dispose();
    expect(handlers.size).toBe(0);
  });
});
