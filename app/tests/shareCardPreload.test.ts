// @vitest-environment node
// S162 (#42): preload bridge for the share card dialog and its hidden render window.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: { invoke: fake.invoke, on: fake.on, removeListener: fake.removeListener },
  webUtils: { getPathForFile: fake.getPathForFile },
}));

import '../src/preload/index';

interface ShareCardBridge {
  save: (...args: unknown[]) => Promise<unknown>;
  copyImage: (...args: unknown[]) => Promise<unknown>;
  copyText: (...args: unknown[]) => Promise<unknown>;
  payload: (...args: unknown[]) => Promise<unknown>;
  ready: (...args: unknown[]) => Promise<unknown>;
}

interface Exposed {
  shareCard?: ShareCardBridge;
}

const exposed = (): Exposed => {
  expect(fake.exposed, 'window.tellurion').toBeTruthy();
  return fake.exposed as Exposed;
};

const bridge = (): ShareCardBridge => {
  const card = exposed().shareCard;
  expect(card, 'shareCard bridge').toBeDefined();
  return card!;
};

const payload = { version: 1 };
const options = { theme: 'light', showQuestion: true, showProcess: true };

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
  fake.on.mockReset();
  fake.removeListener.mockReset();
});

describe('preload shareCard bridge', () => {
  it('exposes exactly the five shareCard methods', () => {
    expect(Object.keys(bridge()).sort()).toEqual(['copyImage', 'copyText', 'payload', 'ready', 'save']);
  });

  it('forwards save(payload, options, fileName) to shareCard:save', async () => {
    await bridge().save(payload, options, 'card.png');
    expect(fake.invoke).toHaveBeenCalledWith('shareCard:save', payload, options, 'card.png');
  });

  it('save with missing or extra arguments answers INVALID without IPC', async () => {
    await expect(bridge().save(payload, options)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().save(payload, options, 'card.png', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('forwards copyImage(payload, options) to shareCard:copyImage', async () => {
    await bridge().copyImage(payload, options);
    expect(fake.invoke).toHaveBeenCalledWith('shareCard:copyImage', payload, options);
    await expect(bridge().copyImage(payload)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().copyImage(payload, options, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('forwards copyText(text) to shareCard:copyText and refuses extra arguments', async () => {
    await bridge().copyText('hello');
    expect(fake.invoke).toHaveBeenCalledWith('shareCard:copyText', 'hello');
    await expect(bridge().copyText('hello', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().copyText()).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('forwards payload() to shareCard:payload with no arguments', async () => {
    await bridge().payload();
    expect(fake.invoke).toHaveBeenCalledWith('shareCard:payload');
    await expect(bridge().payload('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('forwards ready(size) to shareCard:ready and refuses missing arguments', async () => {
    await bridge().ready({ width: 390, height: 512 });
    expect(fake.invoke).toHaveBeenCalledWith('shareCard:ready', { width: 390, height: 512 });
    await expect(bridge().ready()).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing service, remote strip and control bridges intact', () => {
    const host = exposed() as unknown as {
      service?: { send?: unknown };
      remoteStrip?: unknown;
      desktopControl?: { get?: unknown; patch?: unknown };
    };
    expect(typeof host.service?.send).toBe('function');
    expect(host.remoteStrip).toBeDefined();
    expect(typeof host.desktopControl?.get).toBe('function');
    expect(typeof host.desktopControl?.patch).toBe('function');
  });
});
