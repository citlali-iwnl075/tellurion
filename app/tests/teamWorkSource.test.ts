// @vitest-environment node
import { expect, it } from 'vitest';
import type { DirectActivity } from '../../protocol/index';
import type { WorkEvent } from '../../protocol/providers.mjs';
import { createTeamWork } from '../src/main/teamWork';

const lane: DirectActivity = { channelId: 'one', partnerId: 'sam', runId: 'run',
  phase: 'running', steps: [], messageId: 'm', queued: 0, seq: 1, busySince: 0, thinkingSeconds: 1 };
function setup() {
  const m = createTeamWork();
  const send = (event: WorkEvent, channelId = 'one') => m.update({ event, channelId, partnerId: 'sam', runId: 'run' });
  return { ...m, send };
}
it('sends safe operation names only to the exact active channel, partner and run', () => {
  const m = setup();
  m.send({ type: 'command', key: 'internal', value: 'D:\\hidden\\npm.cmd run build --private=value' });
  m.send({ type: 'command', key: 'internal', value: 'ignored' });
  m.send({ type: 'command', key: '2', value: 'upload --dest=/private/git status' });
  m.send({ type: 'file', key: '3', value: 'hidden/普通文件.ts' });
  m.send({ type: 'file', key: '4', value: 'hidden/.env' });
  m.send({ type: 'file', key: '5', value: 'hidden/my-credential.json' });
  m.send({ type: 'file', key: '6', value: 'hidden/file\u202Ecmd.txt' });
  m.send({ type: 'close' }, 'other');
  m.send({ type: 'end', key: 'internal' }, 'other');
  const snap = m.attach(lane).work!;
  expect(snap.map(n => n.label)).toEqual(['npm run build', '', '普通文件.ts', '', '', '']);
  expect(JSON.stringify(snap)).not.toMatch(/hidden|internal|private|credential|value/);
  for (const patch of [{ partnerId: 'else' }, { runId: 'new' }, { channelId: 'two' }, { phase: 'idle' as const }])
    expect(m.attach({ ...lane, ...patch }).work).toBeUndefined();
  m.send({ type: 'end', key: 'internal' });
  expect(snap[0].ended).toBeUndefined();
  expect(m.attach(lane).work![0].ended).toBeGreaterThan(0);
  m.send({ type: 'close' });
  expect(m.attach(lane)).toBe(lane);
});
it('caps each tail and clears on disconnect', () => {
  const m = setup();
  for (let i = 0; i < 32; i++) m.send({ type: 'file', key: String(i), value: i + '.ts' });
  expect(m.attach(lane).work?.length).toBe(16);
  expect(m.attach(lane).work?.[0].label).toBe('16.ts');
  m.clear();
  expect(m.attach(lane)).toBe(lane);
});
