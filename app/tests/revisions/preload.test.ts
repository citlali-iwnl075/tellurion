// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { RevisionBridge } from '../../src/shared/revisions/types';

const fake = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: fake.expose },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn() },
}));
import '../../src/preload/index';

it('exposes only the scoped Office calls, including a live diff and no binary reader', async () => {
  const [name, { revisions }] = fake.expose.mock.calls.find(([name]) => name === 'tellurion')!;
  expect(name).toBe('tellurion');
  const calls: Record<keyof RevisionBridge, unknown[]> = {
    files: ['team'], pick: ['team'], list: ['team','a.docx'], snapshot: ['team','a.docx'],
    diff: ['team','a.docx','one',null], restore: ['team','a.docx','two'],
  };
  expect(Object.keys(revisions).sort()).toEqual(Object.keys(calls).sort());
  for (const [method, args] of Object.entries(calls)) {
    fake.invoke.mockClear();
    await revisions[method](...args);
    expect(fake.invoke.mock.calls).toEqual([['revisions:' + method, ...args]]);
    for (const bad of [args.slice(1), [...args, 'extra']]) {
      expect(await revisions[method](...bad)).toEqual({ok:false, code:'INVALID'});
    }
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  }
});
