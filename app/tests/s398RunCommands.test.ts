import { describe, expect, it, vi } from 'vitest';
import { createCliApprovals, type CliApprovalQuestion } from '../src/main/cliApprovals';

const cmd = (params: Partial<CliApprovalQuestion> = {}): CliApprovalQuestion => ({
  runId: 'run', operation: 'command', command: 'git status', summary: '执行命令\ngit status',
  cwd: '/app', scope: { root: '/app', channelId: 'main', partnerId: 'claude' }, ...params,
});
const setup = () => {
  const send = vi.fn(async () => ({}));
  const record = vi.fn(async (_: unknown) => true);
  const pinned = vi.fn((_root: string, path?: string) => path !== 'link.ts');
  const cli = createCliApprovals({ send, record, pinned });
  const grant = async (q = cmd()) => {
    const result = cli.ask(q);
    const [card] = cli.commandState().eligible;
    expect(cli.grantAfterDecision(card.id, 'stale')).toBeUndefined();
    const finish = cli.grantAfterDecision(card.id, card.resourceVersion)!;
    expect(cli.commandState().active).toHaveLength(0);
    expect(finish()).toBe(true);
    expect(finish()).toBe(false);
    expect(await result).toBe('allowed');
  };
  const manual = async (q: CliApprovalQuestion) => {
    const promise = cli.ask({ ...q, callId: 'one' });
    expect(cli.decided('one', false)).toBe(true);
    expect(await promise).toBe('denied');
  };
  return { send, record, cli, grant, manual };
};

describe('S398 the desktop grant substitutes for only the click', () => {
  for (const partnerId of ['claude','codex']) it(partnerId + ' binds one run, partner and channel, including a real audit call', async () => {
    const { grant, cli, manual, send, record } = setup();
    const scope = { root: '/app', channelId: 'main', partnerId };
    await grant(cmd({ scope }));
    expect(await cli.ask(cmd({ scope, command: 'npm test' }))).toBe('allowed');
    expect(send).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({ runId: 'run', partnerId, channelId: 'main', command: 'npm test' });
    for (const q of [
      cmd({ scope, runId:'other' }), cmd({ scope: { ...scope, partnerId: partnerId === 'codex' ? 'claude' : 'codex' } }),
      cmd({ scope: { ...scope, channelId: 'other' } }), cmd({ scope, cwd: '/extra' }),
      cmd({ scope, operation: 'file_edit' }), cmd({ scope, command: 'git push' }),
      cmd({ scope, command: 'cat link.ts' }), cmd({ scope, command: undefined }), cmd({ scope: undefined }),
    ]) await manual(q);
    expect(record).toHaveBeenCalledTimes(1);
    cli.dispose();
  });
  it('a spoofed heading, risk or an unbound provider never offers a grant', async () => {
    const { cli } = setup();
    for (const q of [cmd({ operation: 'file_edit' }), cmd({ command:'rm x' }), cmd({ scope: undefined }),
      cmd({ scope: { ...cmd().scope!, partnerId:'acp' } })]) {
      const result = cli.ask({ ...q, callId:'id' });
      expect(cli.commandState().eligible).toEqual([]);
      cli.decided('id', true);
      expect(await result).toBe('allowed');
    }
    expect(cli.commandState().active).toEqual([]);
  });
  for (const action of ['disconnect','revoke','abort','stop'] as const) it(action + ' removes the permission', async () => {
    const { cli, grant, manual } = setup();
    await grant();
    if (action === 'disconnect') cli.revoke();
    if (action === 'revoke') cli.revoke('run');
    if (action === 'abort') cli.cancelRun('run');
    if (action === 'stop') cli.dispose();
    expect(cli.commandState().active).toEqual([]);
    await manual(cmd());
  });
  it('denies when audit fails or authority is revoked during the write', async () => {
    const { cli, grant, record } = setup();
    await grant();
    record.mockRejectedValueOnce(new Error('offline'));
    expect(await cli.ask(cmd())).toBe('denied');
    const delayed = cli.ask(cmd());
    cli.revoke();
    expect(await delayed).toBe('denied');
  });
  it('disconnect or cancellation invalidates a late desktop receipt', async () => {
    for (const cancel of [true,false]) {
      const { cli } = setup();
      const pending = cli.ask(cmd());
      const [card] = cli.commandState().eligible;
      const cb = cli.grantAfterDecision(card.id, card.resourceVersion)!;
      if (cancel) cli.cancelRun('run'); else cli.revoke();
      cb();
      expect(await pending).toBe(cancel ? 'cancelled' : 'allowed');
      expect(cli.commandState().active).toEqual([]);
    }
  });
});
