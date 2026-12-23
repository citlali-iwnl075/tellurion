// @vitest-environment node
// S239: wiring helpers used by `main/service.ts` when it creates the duty watcher.
// Pure logic only: no service process, no Electron, no API calls.
import { describe, expect, it, vi } from 'vitest';
import {
  DUTY_ROUTE_PREFIX,
  apiOnlyCandidates,
  createDutyListTeams,
  createDutyRequest,
  isDutyRoute,
  runDutyAsk,
  teamIdsFromChannelPage,
} from '../../src/main/duty/dutyWiring';

describe('isDutyRoute', () => {
  it('accepts only single-segment /v1/internal/duty/<name> paths', () => {
    for (const name of ['triggers', 'status', 'report', 'wake', 'reassign', 'notify', 'wait']) {
      expect(isDutyRoute(`${DUTY_ROUTE_PREFIX}${name}`)).toBe(true);
    }
    for (const bad of [
      '/v1/internal/duty/',
      '/v1/internal/duty',
      '/v1/internal/duty/triggers/extra',
      '/v1/internal/duty/../teams',
      '/v1/internal/duty/Triggers',
      '/v1/internal/duty/trig gers',
      '/v1/internal/duty/triggers?x=1',
      '/v1/internal/duty/triggers#x',
      '/v1/internal/team/send',
      '/v1/channels',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(isDutyRoute(bad)).toBe(false);
    }
  });
});

describe('createDutyRequest', () => {
  it('POSTs the body and returns the service answer for allowed duty routes', async () => {
    const call = vi.fn(async () => ({ state: 'ok' }));
    const request = createDutyRequest(call);
    await expect(request('/v1/internal/duty/triggers', { teamId: 't1' })).resolves.toEqual({ state: 'ok' });
    expect(call).toHaveBeenCalledWith('/v1/internal/duty/triggers', 'POST', { teamId: 't1' });
  });

  it('rejects any path outside /v1/internal/duty/* without touching the client', async () => {
    const call = vi.fn(async () => ({ state: 'ok' }));
    const request = createDutyRequest(call);
    for (const bad of ['/v1/teams', '/v1/internal/duty/../teams', '/v1/internal/team/send', '']) {
      await expect(request(bad, {})).rejects.toThrow('DUTY_ROUTE_NOT_ALLOWED');
    }
    expect(call).not.toHaveBeenCalled();
  });

  it('propagates client failures to the watcher', async () => {
    const call = vi.fn(async () => {
      throw new Error('OFFLINE');
    });
    const request = createDutyRequest(call);
    await expect(request('/v1/internal/duty/status', {})).rejects.toThrow('OFFLINE');
  });
});

describe('team ids from GET /v1/channels', () => {
  it('keeps only team channels, in order, trims and dedupes', () => {
    const page = {
      items: [
        { id: 'c1', kind: 'team', teamId: 'team-a' },
        { id: 'c2', kind: 'direct', teamId: 'team-x' },
        { id: 'c3', kind: 'team', teamId: ' team-b ' },
        { id: 'c4', kind: 'team', teamId: 'team-a' },
        { id: 'c5', kind: 'team', teamId: '' },
        { id: 'c6', kind: 'team' },
        null,
        'junk',
        { id: 'c7', kind: 'team', teamId: 'team-c' },
      ],
    };
    expect(teamIdsFromChannelPage(page)).toEqual(['team-a', 'team-b', 'team-c']);
  });

  it('returns an empty list for missing / foreign pages', () => {
    expect(teamIdsFromChannelPage(undefined)).toEqual([]);
    expect(teamIdsFromChannelPage(null)).toEqual([]);
    expect(teamIdsFromChannelPage({})).toEqual([]);
    expect(teamIdsFromChannelPage({ items: 'nope' })).toEqual([]);
    expect(teamIdsFromChannelPage([])).toEqual([]);
  });

  it('createDutyListTeams re-reads GET /v1/channels on every call', async () => {
    const pages = [
      { items: [{ id: 'c1', kind: 'team', teamId: 'team-a' }] },
      { items: [{ id: 'c1', kind: 'team', teamId: 'team-a' }, { id: 'c2', kind: 'team', teamId: 'team-b' }] },
    ];
    const call = vi.fn(async () => pages.shift());
    const listTeams = createDutyListTeams(call);
    expect(await listTeams()).toEqual(['team-a']);
    expect(await listTeams()).toEqual(['team-a', 'team-b']);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledWith('/v1/channels', 'GET');
  });
});

describe('apiOnlyCandidates', () => {
  it('keeps only API partner views, in the responder plan order', () => {
    const views = [
      { id: 'deepseek', kind: 'api' },
      { id: 'claude', kind: 'cli' },
      { id: 'custom-1', kind: 'api' },
    ];
    const candidates = [
      { provider: 'deepseek', model: 'v3' },
      { provider: 'claude' },
      { provider: 'custom-1', model: 'm' },
      { provider: 'gemini' },
    ];
    expect(apiOnlyCandidates(views, candidates).map((c) => c.provider)).toEqual(['deepseek', 'custom-1']);
    expect(apiOnlyCandidates([], candidates)).toEqual([]);
    expect(apiOnlyCandidates(views, [])).toEqual([]);
  });
});

describe('runDutyAsk', () => {
  const ac = () => new AbortController();

  it('returns the first non-blank answer and never calls later candidates', async () => {
    const calls: string[] = [];
    const signal = ac().signal;
    const text = await runDutyAsk(
      [{ provider: 'deepseek' }, { provider: 'custom-1' }],
      async (candidate) => {
        calls.push(candidate.provider);
        return '  值班没事 \n';
      },
      signal
    );
    expect(text).toBe('  值班没事 \n');
    expect(calls).toEqual(['deepseek']);
  });

  it('falls through thrown, empty and whitespace-only candidates, in order', async () => {
    const calls: string[] = [];
    const text = await runDutyAsk(
      [{ provider: 'a' }, { provider: 'b' }, { provider: 'c' }, { provider: 'd' }],
      async (candidate) => {
        calls.push(candidate.provider);
        if (candidate.provider === 'a') throw new Error('402 quota');
        if (candidate.provider === 'b') return '';
        if (candidate.provider === 'c') return '   ';
        return 'answer from d';
      },
      ac().signal
    );
    expect(text).toBe('answer from d');
    expect(calls).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns null when every candidate fails or answers nothing', async () => {
    const calls: string[] = [];
    const text = await runDutyAsk(
      [{ provider: 'a' }, { provider: 'b' }],
      async (candidate) => {
        calls.push(candidate.provider);
        if (candidate.provider === 'a') throw new Error('network');
        return '   ';
      },
      ac().signal
    );
    expect(text).toBeNull();
    expect(calls).toEqual(['a', 'b']);
    expect(await runDutyAsk([], async () => 'never', ac().signal)).toBeNull();
  });

  it('does not call any candidate when the signal is already aborted', async () => {
    const controller = ac();
    controller.abort();
    const call = vi.fn(async () => 'never');
    expect(await runDutyAsk([{ provider: 'a' }], call, controller.signal)).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('forwards the signal to each call and stops the chain when it aborts mid-way', async () => {
    const controller = ac();
    const seen: AbortSignal[] = [];
    const text = await runDutyAsk(
      [{ provider: 'a' }, { provider: 'b' }, { provider: 'c' }],
      async (candidate, signal) => {
        seen.push(signal);
        expect(signal).toBe(controller.signal);
        if (candidate.provider === 'a') {
          controller.abort();
          throw new Error('timed out');
        }
        return 'should not be reached';
      },
      controller.signal
    );
    expect(text).toBeNull();
    expect(seen).toHaveLength(1);
  });
});
