// @vitest-environment node
// S224 (#137): shared peer-dispatch contract — argument validation, wire-shape validation
// and the plain-language texts handed to the model.
import { describe, expect, it } from 'vitest';
import {
  TEAM_DISPATCH_BROKER_CODES,
  TEAM_DISPATCH_ERROR_CODES,
  TEAM_DISPATCH_ERROR_TEXTS,
  TEAM_DISPATCH_MESSAGE_MAX,
  TEAM_DISPATCH_PREFER_MAX,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_UNAVAILABLE_TEXT,
  isTeamDispatchBrokerCode,
  isTeamDispatchErrorCode,
  isTeamDispatchTaskStatus,
  normalizeTeamDispatchMessage,
  normalizeTeamDispatchGoalViewData,
  normalizeTeamDispatchProposalResult,
  normalizeTeamDispatchSendData,
  normalizeTeamDispatchTask,
  normalizeTeamDispatchTaskData,
  normalizeTeamDispatchTaskListData,
  normalizeTeamDispatchTo,
  parseTeamDispatchGoalArgs,
  parseTeamDispatchProposalArgs,
  parseTeamDispatchReviewArgs,
  parseTeamDispatchSendArgs,
  parseTeamDispatchTaskArgs,
  teamDispatchErrorText,
  teamDispatchGoalViewText,
  teamDispatchProposalText,
  teamDispatchReviewText,
  teamDispatchSuccessText,
  teamDispatchTaskCreateText,
  teamDispatchTaskListText,
  teamDispatchTaskOpForTool,
  teamDispatchTaskStatusLabel,
  teamDispatchTaskSummary,
  teamDispatchTaskUpdateText,
  teamDispatchToolErrorText,
} from '../../src/shared/teamDispatch/tool';
import { makeTask } from './harness';

describe('parseTeamDispatchSendArgs', () => {
  it('accepts the minimal call and trims the message', () => {
    expect(parseTeamDispatchSendArgs({ message: '  帮我看一下表格  ' })).toEqual({
      ok: true,
      to: 'auto',
      message: '帮我看一下表格',
    });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi' })).toEqual({ ok: true, to: 'auto', message: 'hi' });
    expect(parseTeamDispatchSendArgs({ to: 'all', message: 'hi' })).toEqual({ ok: true, to: 'all', message: 'hi' });
    expect(parseTeamDispatchSendArgs({ to: ' 二号 ', message: 'hi' })).toEqual({ ok: true, to: '二号', message: 'hi' });
  });

  it('validates message: trimmed length 1..4000', () => {
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: '' })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: '   \n\t ' })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 7 })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto' })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'x'.repeat(TEAM_DISPATCH_MESSAGE_MAX) })).toMatchObject({
      ok: true,
    });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'x'.repeat(TEAM_DISPATCH_MESSAGE_MAX + 1) })).toEqual({
      ok: false,
    });
    // Surrounding whitespace is trimmed before the length check.
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: `  ${'x'.repeat(TEAM_DISPATCH_MESSAGE_MAX)}  ` })).toMatchObject({
      ok: true,
    });
  });

  it('rejects bad recipients: non-string, blank, too long or control characters', () => {
    for (const to of [7, {}, [], '', '   ', 'x'.repeat(65), 'a\u0000b', 'a\nb']) {
      expect(parseTeamDispatchSendArgs({ to, message: 'hi' })).toEqual({ ok: false });
    }
    expect(parseTeamDispatchSendArgs({ to: 'x'.repeat(64), message: 'hi' })).toMatchObject({ ok: true });
  });

  it('accepts prefer only with to:"auto", at most 8 names, trimmed and deduped', () => {
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer: ['二号', ' 三号 ', '二号'] })).toEqual({
      ok: true,
      to: 'auto',
      message: 'hi',
      prefer: ['二号', '三号'],
    });
    // Omitting `to` means "auto", so prefer is allowed too.
    expect(parseTeamDispatchSendArgs({ message: 'hi', prefer: ['二号'] })).toEqual({
      ok: true,
      to: 'auto',
      message: 'hi',
      prefer: ['二号'],
    });
    // Empty prefer is treated as absent.
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer: [] })).toEqual({
      ok: true,
      to: 'auto',
      message: 'hi',
    });
    // prefer with a named or broadcast recipient is invalid.
    expect(parseTeamDispatchSendArgs({ to: '二号', message: 'hi', prefer: ['三号'] })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'all', message: 'hi', prefer: ['三号'] })).toEqual({ ok: false });
    // More than 8 items (even duplicates) is invalid.
    const nine = Array.from({ length: TEAM_DISPATCH_PREFER_MAX + 1 }, (_, i) => `伙伴${i}`);
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer: nine })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer: nine.slice(0, 8) })).toMatchObject({ ok: true });
    // Each item must be a non-blank partner name; "auto" / "all" are not names.
    for (const prefer of [[''], ['   '], [7], ['auto'], ['all'], ['x'.repeat(65)], ['a\u0000b']]) {
      expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer })).toEqual({ ok: false });
    }
    for (const prefer of ['二号', 7, {}, null]) {
      expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', prefer })).toEqual({ ok: false });
    }
  });

  it('rejects unknown keys and non-object inputs', () => {
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', extra: 1 })).toEqual({ ok: false });
    // Spoofing the token-bound identity through tool arguments is just an unknown key.
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', runId: 'other' })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', channelId: 'other' })).toEqual({ ok: false });
    expect(parseTeamDispatchSendArgs({ to: 'auto', message: 'hi', partnerId: 'claude' })).toEqual({ ok: false });
    for (const raw of [null, undefined, 'hi', 7, [], true]) {
      expect(parseTeamDispatchSendArgs(raw)).toEqual({ ok: false });
    }
  });
});

describe('normalizers', () => {
  it('normalizeTeamDispatchMessage / normalizeTeamDispatchTo', () => {
    expect(normalizeTeamDispatchMessage('  hi ')).toBe('hi');
    expect(normalizeTeamDispatchMessage('   ')).toBeNull();
    expect(normalizeTeamDispatchTo(' 二号 ')).toBe('二号');
    expect(normalizeTeamDispatchTo('')).toBeNull();
    expect(normalizeTeamDispatchTo('a\u0007b')).toBeNull();
  });

  it('normalizeTeamDispatchSendData validates the fixed success shape', () => {
    const data = {
      queued: [{ partnerId: 'p2', name: '二号' }],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
    };
    expect(normalizeTeamDispatchSendData(data)).toEqual({
      queued: [{ partnerId: 'p2', name: '二号' }],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
    });
    expect(normalizeTeamDispatchSendData({ queued: [], picked: null })).toEqual({ queued: [], picked: null });
    expect(normalizeTeamDispatchSendData({ queued: [] })).toEqual({ queued: [], picked: null });

    const bad = [
      null,
      [],
      'x',
      {},
      { queued: 'nope', picked: null },
      { queued: [{ partnerId: '', name: '二号' }], picked: null },
      { queued: [{ partnerId: 'p2', name: '' }], picked: null },
      { queued: [{ partnerId: 1, name: '二号' }], picked: null },
      { queued: [null], picked: null },
      { queued: [], picked: { partnerId: 'p2', name: '二号', quotaUsed: '12', quotaFresh: true } },
      { queued: [], picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: 'yes' } },
      { queued: [], picked: { partnerId: '', name: '二号', quotaUsed: 12, quotaFresh: true } },
      { queued: [], picked: [] },
    ];
    for (const payload of bad) expect(normalizeTeamDispatchSendData(payload)).toBeNull();
  });
});

describe('plain-language texts', () => {
  it('success without a picked partner says queued and never claims the recipient read it', () => {
    const text = teamDispatchSuccessText({ queued: [{ partnerId: 'p2', name: '二号' }], picked: null });
    expect(text).toContain('已排队给二号');
    expect(text).toContain('对方有空时才会处理');
    expect(text).not.toContain('已读');
    expect(text).not.toContain('自动挑选');
    // Never leaks ids, paths or URLs.
    expect(text).not.toContain('p2');
  });

  it('success for multiple recipients lists every name', () => {
    const text = teamDispatchSuccessText({
      queued: [
        { partnerId: 'p2', name: '二号' },
        { partnerId: 'p3', name: '三号' },
      ],
      picked: null,
    });
    expect(text).toContain('已排队给二号、三号');
  });

  it('auto pick mentions the chosen partner, availability and quota percentage', () => {
    const text = teamDispatchSuccessText({
      queued: [{ partnerId: 'p2', name: '二号' }],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
    });
    expect(text).toContain('已排队给二号');
    expect(text).toContain('自动挑选：二号，有空，额度用了 12%');
    expect(text).not.toContain('数字可能不是最新');
    expect(text).not.toContain('已读');
  });

  it('stale quota is called out and odd numbers are clamped/rounded', () => {
    const stale = teamDispatchSuccessText({
      queued: [{ partnerId: 'p2', name: '二号' }],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12.6, quotaFresh: false },
    });
    expect(stale).toContain('额度用了 13%');
    expect(stale).toContain('数字可能不是最新');
    const clamped = teamDispatchSuccessText({
      queued: [],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 180, quotaFresh: true },
    });
    expect(clamped).toContain('额度用了 100%');
    expect(clamped).toContain('已排队。');
  });

  it('every error code has a distinct one-line explanation with a next step', () => {
    const texts = new Set<string>();
    for (const code of TEAM_DISPATCH_ERROR_CODES) {
      const text = TEAM_DISPATCH_ERROR_TEXTS[code];
      expect(text.length).toBeGreaterThan(15);
      expect(text).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
      texts.add(text);
      expect(teamDispatchErrorText(code)).toBe(text);
      expect(teamDispatchToolErrorText(code)).toBe(`${code}: ${text}`);
    }
    expect(texts.size).toBe(TEAM_DISPATCH_ERROR_CODES.length);
    expect(isTeamDispatchErrorCode('RATE_LIMIT')).toBe(true);
    expect(isTeamDispatchErrorCode('UNAVAILABLE')).toBe(false);
    expect(isTeamDispatchBrokerCode('UNAVAILABLE')).toBe(true);
    expect(TEAM_DISPATCH_BROKER_CODES).toContain('UNAVAILABLE');
    expect(TEAM_DISPATCH_TOOL_SEND_MESSAGE).toBe('send_message');
  });

  it('UNKNOWN_PARTNER lists the existing partner names', () => {
    const text = teamDispatchErrorText('UNKNOWN_PARTNER', ['二号', '三号']);
    expect(text).toContain('没有找到叫这个名字的伙伴（现有伙伴：二号、三号）');
    expect(text).toContain('"auto"');
    // Bad entries are ignored, duplicates removed.
    expect(teamDispatchErrorText('UNKNOWN_PARTNER', ['二号', 7, '', '二号'])).toContain('现有伙伴：二号');
    expect(teamDispatchErrorText('UNKNOWN_PARTNER', [])).toBe(TEAM_DISPATCH_ERROR_TEXTS.UNKNOWN_PARTNER);
    expect(teamDispatchErrorText('UNKNOWN_PARTNER', 'nope')).toBe(TEAM_DISPATCH_ERROR_TEXTS.UNKNOWN_PARTNER);
  });

  it('NO_FREE_PARTNER lists each partner busy/free with quota and freshness', () => {
    const text = teamDispatchErrorText('NO_FREE_PARTNER', [
      { name: '二号', busy: true, quotaUsed: 80, quotaFresh: true },
      { name: '三号', busy: true, quotaUsed: 10, quotaFresh: false },
      { name: '四号', busy: false, quotaUsed: 100, quotaFresh: true },
      { name: '', busy: true, quotaUsed: 1, quotaFresh: true },
      null,
    ]);
    expect(text).toContain('二号：忙，额度用了 80%');
    expect(text).toContain('三号：忙，额度用了 10%（数字可能不是最新）');
    expect(text).toContain('四号：有空，额度用了 100%');
    expect(text).toContain('把 to 改成某位伙伴的名字排队等他有空，或者先自己把这件事做完');
    expect(teamDispatchErrorText('NO_FREE_PARTNER', [])).toBe(TEAM_DISPATCH_ERROR_TEXTS.NO_FREE_PARTNER);
    expect(teamDispatchErrorText('NO_FREE_PARTNER', ['二号'])).toBe(TEAM_DISPATCH_ERROR_TEXTS.NO_FREE_PARTNER);
  });

  it('UNAVAILABLE has its own failing-service text with a next step', () => {
    expect(teamDispatchErrorText('UNAVAILABLE')).toBe(TEAM_DISPATCH_UNAVAILABLE_TEXT);
    expect(teamDispatchErrorText('UNAVAILABLE')).toContain('派工服务现在不可用');
    expect(teamDispatchErrorText('UNAVAILABLE')).toContain('先自己完成');
    expect(teamDispatchToolErrorText('UNAVAILABLE')).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
  });
});

describe('parseTeamDispatchTaskArgs (S225)', () => {
  it('list: accepts omitted or valid status only, rejects other keys (identity spoofing)', () => {
    expect(parseTeamDispatchTaskArgs({ op: 'list' })).toEqual({ ok: true, op: 'list' });
    expect(parseTeamDispatchTaskArgs({ op: 'list', status: 'in_progress' })).toEqual({
      ok: true,
      op: 'list',
      status: 'in_progress',
    });
    for (const bad of [
      {},
      { op: 'delete' },
      { op: 1 },
      { op: 'list', status: 'blocked' },
      { op: 'list', status: null },
      { op: 'list', runId: 'r' },
      { op: 'list', cwd: 'C:\\x' },
      { op: 'list', to: 'auto' },
    ]) {
      expect(parseTeamDispatchTaskArgs(bad)).toEqual({ ok: false });
    }
  });

  it('create: trims title/description/owner, dedupes blockedBy and enforces every limit', () => {
    expect(
      parseTeamDispatchTaskArgs({
        op: 'create',
        title: '  修好登录  ',
        description: '  登录按钮没反应\n第二行  ',
        owner: ' 二号 ',
        blockedBy: ['task-0', ' task-0 ', 'task-1'],
      })
    ).toEqual({
      ok: true,
      op: 'create',
      title: '修好登录',
      description: '登录按钮没反应\n第二行',
      owner: '二号',
      blockedBy: ['task-0', 'task-1'],
    });
    expect(parseTeamDispatchTaskArgs({ op: 'create', title: 'hi' })).toEqual({
      ok: true,
      op: 'create',
      title: 'hi',
    });
    // Blank description / empty blockedBy are treated as omitted.
    expect(parseTeamDispatchTaskArgs({ op: 'create', title: 'hi', description: '   ', blockedBy: [] })).toEqual({
      ok: true,
      op: 'create',
      title: 'hi',
    });
    // Exactly at the limits is allowed.
    expect(
      parseTeamDispatchTaskArgs({
        op: 'create',
        title: 'x'.repeat(200),
        description: 'y'.repeat(4000),
        owner: 'o'.repeat(64),
        blockedBy: Array.from({ length: 8 }, (_, i) => `b${i}`),
      }).ok
    ).toBe(true);

    const bad: unknown[] = [
      { op: 'create' },
      { op: 'create', title: '' },
      { op: 'create', title: '   ' },
      { op: 'create', title: 'x'.repeat(201) },
      { op: 'create', title: 'bad\u0007bell' },
      { op: 'create', title: 7 },
      { op: 'create', title: 'hi', description: 'y'.repeat(4001) },
      { op: 'create', title: 'hi', description: 'has\u0000nul' },
      { op: 'create', title: 'hi', description: null },
      { op: 'create', title: 'hi', owner: '' },
      { op: 'create', title: 'hi', owner: '   ' },
      { op: 'create', title: 'hi', owner: 'x'.repeat(65) },
      { op: 'create', title: 'hi', owner: 'auto' },
      { op: 'create', title: 'hi', owner: 'ALL' },
      { op: 'create', title: 'hi', owner: 'bad\nname' },
      { op: 'create', title: 'hi', blockedBy: 'task-1' },
      { op: 'create', title: 'hi', blockedBy: Array.from({ length: 9 }, (_, i) => `b${i}`) },
      { op: 'create', title: 'hi', blockedBy: [''] },
      { op: 'create', title: 'hi', blockedBy: ['has space'] },
      { op: 'create', title: 'hi', blockedBy: ['x'.repeat(129)] },
      { op: 'create', title: 'hi', blockedBy: [1] },
      { op: 'create', title: 'hi', runId: 'run-x' },
      { op: 'create', title: 'hi', channelId: 'ch' },
      { op: 'create', title: 'hi', partnerId: 'claude' },
      { op: 'create', title: 'hi', message: 'hi' },
      { op: 'create', title: 'hi', status: 'pending' },
    ];
    for (const payload of bad) expect(parseTeamDispatchTaskArgs(payload)).toEqual({ ok: false });
  });

  it('update: requires id, integer expectedUpdatedAt and at least one of status/owner', () => {
    expect(
      parseTeamDispatchTaskArgs({ op: 'update', id: ' task-1 ', expectedUpdatedAt: 1700000000000, status: 'completed' })
    ).toEqual({
      ok: true,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 1700000000000,
      status: 'completed',
    });
    expect(
      parseTeamDispatchTaskArgs({ op: 'update', id: 'task-1', expectedUpdatedAt: 0, owner: '三号' })
    ).toEqual({ ok: true, op: 'update', id: 'task-1', expectedUpdatedAt: 0, owner: '三号' });
    expect(
      parseTeamDispatchTaskArgs({
        op: 'update',
        id: 'task-1',
        expectedUpdatedAt: 5,
        status: 'in_progress',
        owner: '三号',
      }).ok
    ).toBe(true);

    const bad: unknown[] = [
      { op: 'update', expectedUpdatedAt: 1, status: 'completed' },
      { op: 'update', id: '', expectedUpdatedAt: 1, status: 'completed' },
      { op: 'update', id: 'task 1', expectedUpdatedAt: 1, status: 'completed' },
      { op: 'update', id: 'x'.repeat(129), expectedUpdatedAt: 1, status: 'completed' },
      { op: 'update', id: 'task-1', status: 'completed' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1 },
      { op: 'update', id: 'task-1', expectedUpdatedAt: -1, status: 'completed' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1.5, status: 'completed' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: '1', status: 'completed' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: 'done' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: null },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, owner: 'auto' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: 'completed', runId: 'r' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: 'completed', title: 'x' },
    ];
    for (const payload of bad) expect(parseTeamDispatchTaskArgs(payload)).toEqual({ ok: false });
    expect(parseTeamDispatchTaskArgs(null)).toEqual({ ok: false });
    expect(parseTeamDispatchTaskArgs('list')).toEqual({ ok: false });
  });

  it('maps the three tool names to ops', () => {
    expect(teamDispatchTaskOpForTool(TEAM_DISPATCH_TOOL_TASK_LIST)).toBe('list');
    expect(teamDispatchTaskOpForTool(TEAM_DISPATCH_TOOL_TASK_CREATE)).toBe('create');
    expect(teamDispatchTaskOpForTool(TEAM_DISPATCH_TOOL_TASK_UPDATE)).toBe('update');
    expect(teamDispatchTaskOpForTool(TEAM_DISPATCH_TOOL_SEND_MESSAGE)).toBeNull();
    expect(teamDispatchTaskOpForTool('nope')).toBeNull();
  });
});

describe('task wire-shape normalization (S225)', () => {
  it('normalizes one card, defaulting null/missing owner to null and null/missing blockedBy to []', () => {
    expect(normalizeTeamDispatchTask(makeTask())).toEqual(makeTask());
    expect(
      normalizeTeamDispatchTask({
        id: 'task-1',
        title: ' 修好登录 ',
        status: 'in_progress',
        owner: '二号',
        blockedBy: ['a', 'a', 'b'],
        updatedAt: 5,
      })
    ).toEqual({
      id: 'task-1',
      title: '修好登录',
      status: 'in_progress',
      owner: '二号',
      blockedBy: ['a', 'b'],
      updatedAt: 5,
    });
    expect(
      normalizeTeamDispatchTask({ id: 't', title: 't', status: 'pending', owner: null, updatedAt: 0 })
    ).toEqual({ id: 't', title: 't', status: 'pending', owner: null, blockedBy: [], updatedAt: 0 });
    expect(
      normalizeTeamDispatchTask({ id: 't', title: 't', status: 'completed', owner: undefined, blockedBy: null, updatedAt: 1 })
    ).toEqual({ id: 't', title: 't', status: 'completed', owner: null, blockedBy: [], updatedAt: 1 });
  });

  it('rejects cards with any wrong field', () => {
    const base = makeTask();
    const bad: unknown[] = [
      null,
      'x',
      { ...base, id: '' },
      { ...base, id: 'has space' },
      { ...base, title: '' },
      { ...base, title: '   ' },
      { ...base, title: 7 },
      { ...base, status: 'blocked' },
      { ...base, owner: 2 },
      { ...base, blockedBy: 'a' },
      { ...base, blockedBy: [''] },
      { ...base, updatedAt: '1700000000000' },
      { ...base, updatedAt: -1 },
      { ...base, updatedAt: 1.5 },
      { id: 't', title: 't', status: 'pending' },
    ];
    for (const payload of bad) expect(normalizeTeamDispatchTask(payload)).toBeNull();
  });

  it('validates { tasks } and { task } envelopes and caps list output at 100 cards', () => {
    expect(normalizeTeamDispatchTaskListData({ tasks: [] })).toEqual({ tasks: [] });
    expect(normalizeTeamDispatchTaskListData({ tasks: [makeTask()] })).toEqual({ tasks: [makeTask()] });
    expect(normalizeTeamDispatchTaskData({ task: makeTask() })).toEqual({ task: makeTask() });

    const many = Array.from({ length: 130 }, (_, i) => makeTask({ id: `t-${i}` }));
    const capped = normalizeTeamDispatchTaskListData({ tasks: many });
    expect(capped?.tasks).toHaveLength(100);
    expect(capped?.tasks[99].id).toBe('t-99');

    for (const payload of [
      null,
      {},
      { tasks: 'nope' },
      { tasks: [makeTask(), { id: 'broken' }] },
      { task: { id: 'broken' } },
      { nope: true },
    ]) {
      expect(normalizeTeamDispatchTaskListData(payload)).toBeNull();
    }
    expect(normalizeTeamDispatchTaskData({ task: { id: 'broken' } })).toBeNull();
    expect(normalizeTeamDispatchTaskData({ task: makeTask(), tasks: [] })).toEqual({ task: makeTask() });
  });
});

describe('task plain-language texts (S225)', () => {
  it('labels the three task statuses in Chinese', () => {
    expect(teamDispatchTaskStatusLabel('pending')).toBe('待办');
    expect(teamDispatchTaskStatusLabel('in_progress')).toBe('进行中');
    expect(teamDispatchTaskStatusLabel('completed')).toBe('已完成');
    expect(isTeamDispatchTaskStatus('pending')).toBe(true);
    expect(isTeamDispatchTaskStatus('in_progress')).toBe(true);
    expect(isTeamDispatchTaskStatus('completed')).toBe(true);
    expect(isTeamDispatchTaskStatus('done')).toBe(false);
  });

  it('task_list text lists id/title/status/owner/blockedBy/updatedAt and handles empty boards and filters', () => {
    const task = makeTask({ owner: '二号', blockedBy: ['task-0', 'task-2'], status: 'in_progress' });
    const text = teamDispatchTaskListText({ tasks: [task, makeTask({ id: 'task-2', title: '写测试' })] });
    expect(text).toContain('这个频道现在有 2 张卡片');
    expect(text).toContain('1. id=task-1，标题「修好登录」，状态：进行中，负责人：二号，前置：task-0、task-2，updatedAt=1700000000000');
    expect(text).toContain('2. id=task-2，标题「写测试」，状态：待办，负责人：未指派，前置：无');

    expect(teamDispatchTaskListText({ tasks: [] })).toBe('这个频道目前没有卡片。');
    expect(teamDispatchTaskListText({ tasks: [] }, 'completed')).toBe('这个频道里状态是「已完成」的卡片一张也没有。');
    expect(teamDispatchTaskListText({ tasks: [task] }, 'in_progress')).toContain('状态是「进行中」的卡片共 1 张');
  });

  it('task_create text reminds the model that creating a card wakes nobody and to send_message', () => {
    const owned = teamDispatchTaskCreateText({ task: makeTask({ id: 'task-new', owner: '二号' }) });
    expect(owned).toContain('已建卡：修好登录');
    expect(owned).toContain('id=task-new');
    expect(owned).toContain('建卡不会叫醒');
    expect(owned).toContain('要通知负责人二号，就另外用 send_message 发给他');
    expect(owned).not.toContain('已读');

    const unowned = teamDispatchTaskCreateText({ task: makeTask({ id: 'task-new', owner: null }) });
    expect(unowned).toContain('建卡不会叫醒');
    expect(unowned).toContain('send_message');
    expect(unowned).not.toContain('已读');
    expect(unowned).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
  });

  it('task_update text renders the resulting card and never claims a notification was delivered', () => {
    const text = teamDispatchTaskUpdateText({
      task: makeTask({ status: 'completed', owner: '三号', updatedAt: 1700000000200 }),
    });
    expect(text).toContain('已更新卡片「修好登录」');
    expect(text).toContain('状态：已完成');
    expect(text).toContain('负责人：三号');
    expect(text).toContain('updatedAt=1700000000200');
    expect(text).toContain('send_message');
    expect(text).not.toContain('已读');
    expect(teamDispatchTaskUpdateText({ task: makeTask({ owner: null }) })).toContain('负责人：未指派');
  });

  it('REVISION_CONFLICT text appends the latest card, NOT_FOUND suggests task_list, both stay plain', () => {
    const base = TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT;
    const latest = makeTask({ status: 'in_progress', owner: '二号', updatedAt: 1700000000500 });
    const conflict = teamDispatchErrorText('REVISION_CONFLICT', undefined, latest);
    expect(conflict).toBe(`${base}最新状态：${teamDispatchTaskSummary(latest)}。`);
    expect(conflict).toContain('id=task-1');
    expect(conflict).toContain('状态：进行中');
    expect(conflict).toContain('负责人：二号');
    expect(conflict).toContain('updatedAt=1700000000500');
    expect(teamDispatchToolErrorText('REVISION_CONFLICT', undefined, latest).startsWith('REVISION_CONFLICT: ')).toBe(true);
    // Malformed or missing latest card falls back to the base text.
    expect(teamDispatchErrorText('REVISION_CONFLICT')).toBe(base);
    expect(teamDispatchErrorText('REVISION_CONFLICT', undefined, { id: 'broken' })).toBe(base);

    const missing = teamDispatchErrorText('NOT_FOUND');
    expect(missing).toBe(TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND);
    expect(missing).toContain('task_list');
    expect(missing).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
    expect(teamDispatchErrorText('NOT_FOUND')).not.toContain('已读');
  });
});

describe('goal_view + G1a fields (S234)', () => {
  it('task_create accepts parentId (blank = top level) and checklist ([] allowed)', () => {
    expect(
      parseTeamDispatchTaskArgs({
        op: 'create',
        title: ' 子卡 ',
        parentId: ' task-1 ',
        checklist: [
          { title: ' 第一步 ', done: false },
          { title: '第二步', done: true },
        ],
      })
    ).toEqual({
      ok: true,
      op: 'create',
      title: '子卡',
      parentId: 'task-1',
      checklist: [
        { title: '第一步', done: false },
        { title: '第二步', done: true },
      ],
    });
    expect(parseTeamDispatchTaskArgs({ op: 'create', title: 'x', parentId: '   ' })).toEqual({
      ok: true,
      op: 'create',
      title: 'x',
    });
    expect(parseTeamDispatchTaskArgs({ op: 'create', title: 'x', parentId: null })).toEqual({
      ok: true,
      op: 'create',
      title: 'x',
    });
    expect(parseTeamDispatchTaskArgs({ op: 'create', title: 'x', checklist: [] })).toEqual({
      ok: true,
      op: 'create',
      title: 'x',
      checklist: [],
    });
  });

  it('task_update accepts checklist ([] clears) and note ("" clears), trimming values', () => {
    expect(
      parseTeamDispatchTaskArgs({ op: 'update', id: 'task-1', expectedUpdatedAt: 5, checklist: [] })
    ).toEqual({ ok: true, op: 'update', id: 'task-1', expectedUpdatedAt: 5, checklist: [] });
    expect(
      parseTeamDispatchTaskArgs({
        op: 'update',
        id: 'task-1',
        expectedUpdatedAt: 5,
        checklist: [{ title: ' 改 CSS ', done: true }],
        note: '  已交件  ',
      })
    ).toEqual({
      ok: true,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 5,
      checklist: [{ title: '改 CSS', done: true }],
      note: '已交件',
    });
    expect(parseTeamDispatchTaskArgs({ op: 'update', id: 'task-1', expectedUpdatedAt: 5, note: '' })).toEqual({
      ok: true,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 5,
      note: '',
    });
    expect(parseTeamDispatchTaskArgs({ op: 'update', id: 'task-1', expectedUpdatedAt: 5, note: 'x'.repeat(2000) })).toMatchObject({
      ok: true,
      note: 'x'.repeat(2000),
    });
    // no-op update (none of status / owner / checklist / note) is still rejected
    expect(parseTeamDispatchTaskArgs({ op: 'update', id: 'task-1', expectedUpdatedAt: 5 })).toEqual({ ok: false });
  });

  it('rejects bad parentId / checklist / note wire shapes', () => {
    const bad: Record<string, unknown>[] = [
      { op: 'create', title: 'x', parentId: 7 },
      { op: 'create', title: 'x', parentId: 'bad id' },
      { op: 'create', title: 'x', parentId: 'x'.repeat(129) },
      { op: 'create', title: 'x', checklist: 'nope' },
      { op: 'create', title: 'x', checklist: Array.from({ length: 9 }, (_, i) => ({ title: `s${i}`, done: false })) },
      { op: 'create', title: 'x', checklist: [{ title: '', done: false }] },
      { op: 'create', title: 'x', checklist: [{ title: 'x'.repeat(41), done: false }] },
      { op: 'create', title: 'x', checklist: [{ title: 'ok', done: 'yes' }] },
      { op: 'create', title: 'x', checklist: [{ title: 'ok', done: false, extra: 1 }] },
      { op: 'create', title: 'x', checklist: [null] },
      { op: 'create', title: 'x', note: 'nope' },
      { op: 'create', title: 'x', status: 'pending' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, parentId: 'task-2' },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, checklist: [{ title: 'ok', done: false, extra: 1 }] },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, checklist: [{ title: 'ok' }] },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, note: 42 },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, note: 'x'.repeat(2001) },
      { op: 'update', id: 'task-1', expectedUpdatedAt: 1, note: 'bad\u0007bell' },
    ];
    for (const args of bad) expect(parseTeamDispatchTaskArgs(args)).toEqual({ ok: false });
  });

  it('normalizes the G1a card fields (parentId / position / checklist / review / notes)', () => {
    const full = {
      ...makeTask(),
      parentId: 'task-0',
      position: 2,
      checklist: [
        { title: '改 CSS', done: true },
        { title: '补测试', done: false },
      ],
      needsReview: true,
      reviewState: 'waiting',
      reviewer: ' 小克 ',
      reviewRound: 1,
      reviewNote: ' 看过了 ',
      description: ' 说明 ',
      submissionNote: ' 交件 ',
    };
    expect(normalizeTeamDispatchTask(full)).toEqual({
      ...makeTask(),
      parentId: 'task-0',
      position: 2,
      checklist: [
        { title: '改 CSS', done: true },
        { title: '补测试', done: false },
      ],
      needsReview: true,
      reviewState: 'waiting',
      reviewer: '小克',
      reviewRound: 1,
      reviewNote: '看过了',
      description: '说明',
      submissionNote: '交件',
    });
    // null / missing optional fields stay omitted (old fixtures keep their shape)
    expect(
      normalizeTeamDispatchTask({
        ...makeTask(),
        parentId: null,
        reviewer: null,
        reviewNote: null,
        description: undefined,
        submissionNote: null,
      })
    ).toEqual(makeTask());
    expect(normalizeTeamDispatchTask({ ...makeTask(), reviewer: '  ', reviewNote: '   ' })).toEqual({
      ...makeTask(),
      reviewer: null,
      reviewNote: null,
    });
    const bad: Record<string, unknown>[] = [
      { ...full, parentId: 'bad id' },
      { ...full, position: -1 },
      { ...full, position: 1.5 },
      { ...full, checklist: 'nope' },
      { ...full, checklist: [{ title: '', done: true }] },
      { ...full, checklist: [{ title: 'ok', done: 1 }] },
      { ...full, needsReview: 'yes' },
      { ...full, reviewState: '' },
      { ...full, reviewer: 3 },
      { ...full, reviewRound: -1 },
      { ...full, reviewNote: 9 },
      { ...full, description: 9 },
      { ...full, submissionNote: 9 },
    ];
    for (const card of bad) expect(normalizeTeamDispatchTask(card)).toBeNull();
  });

  it('goal_view arguments accept only an empty object', () => {
    expect(parseTeamDispatchGoalArgs(undefined)).toEqual({ ok: true });
    expect(parseTeamDispatchGoalArgs(null)).toEqual({ ok: true });
    expect(parseTeamDispatchGoalArgs({})).toEqual({ ok: true });
    for (const bad of ['x', [], 1, { limit: 5 }, { runId: 'r' }, { status: 'pending' }]) {
      expect(parseTeamDispatchGoalArgs(bad)).toEqual({ ok: false });
    }
  });

  it('normalizes GoalView data and caps the task list at 200 cards', () => {
    expect(normalizeTeamDispatchGoalViewData({ autopilot: true, tasks: [] })).toEqual({
      goalTitle: null,
      autopilot: true,
      tasks: [],
    });
    expect(
      normalizeTeamDispatchGoalViewData({ goalTitle: ' 修好登录 ', autopilot: false, tasks: [makeTask()] })
    ).toEqual({ goalTitle: '修好登录', autopilot: false, tasks: [makeTask()] });
    expect(normalizeTeamDispatchGoalViewData({ goalTitle: null, autopilot: true, tasks: [] })).toEqual({
      goalTitle: null,
      autopilot: true,
      tasks: [],
    });
    const many = Array.from({ length: 230 }, (_, i) => makeTask({ id: `t-${i}` }));
    expect(normalizeTeamDispatchGoalViewData({ autopilot: true, tasks: many })?.tasks).toHaveLength(200);
    const bad: unknown[] = [
      null,
      {},
      { autopilot: true },
      { autopilot: true, tasks: 'x' },
      { autopilot: true, tasks: [{ id: 'broken' }] },
      { goalTitle: 7, autopilot: true, tasks: [] },
      { autopilot: 'yes', tasks: [] },
    ];
    for (const raw of bad) expect(normalizeTeamDispatchGoalViewData(raw)).toBeNull();
  });

  it('goal_view text shows title, autopilot, checklist progress, review state and child indentation', () => {
    const parent = makeTask({
      id: 'task-1',
      title: '修好登录',
      owner: '二号',
      status: 'in_progress',
      position: 0,
      checklist: [
        { title: '改 CSS', done: true },
        { title: '补测试', done: false },
      ],
      reviewState: 'waiting',
      reviewRound: 1,
    });
    const child = makeTask({
      id: 'task-2',
      title: '写测试',
      parentId: 'task-1',
      position: 0,
      reviewState: 'passed',
      needsReview: true,
    });
    const text = teamDispatchGoalViewText({ goalTitle: '登录问题清零', autopilot: true, tasks: [parent, child] });
    expect(text).toContain('团队目标：「登录问题清零」');
    expect(text).toContain('自动推进：开着');
    expect(text).toContain('目标看板共 2 张卡片');
    expect(text).toContain('1. id=task-1，标题「修好登录」，状态：进行中，负责人：二号');
    expect(text).toContain('小步骤 1/2（[x] 改 CSS；[ ] 补测试）');
    expect(text).toContain('审查：排队等审查（第 1 轮）');
    expect(text).toContain('  1.1. id=task-2，标题「写测试」');
    expect(text).toContain('审查：审查通过');
    expect(text).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);

    expect(teamDispatchGoalViewText({ goalTitle: null, autopilot: false, tasks: [] })).toBe(
      '团队目标：还没设标题，自动推进：关着。\n看板上还没有卡片。'
    );
    const noReview = teamDispatchGoalViewText({
      goalTitle: null,
      autopilot: true,
      tasks: [makeTask({ needsReview: true })],
    });
    expect(noReview).toContain('审查：需要审查');
    const loopA = makeTask({ id: 'a', parentId: 'b' });
    const loopB = makeTask({ id: 'b', parentId: 'a' });
    const loopText = teamDispatchGoalViewText({ goalTitle: '环', autopilot: true, tasks: [loopA, loopB] });
    expect(loopText).toContain('id=a');
    expect(loopText).toContain('id=b');
  });
});

describe('task_review + task_propose_change (S234b)', () => {
  it('parses task_review arguments strictly (verdict, note rules, unknown keys)', () => {
    expect(parseTeamDispatchReviewArgs({ id: 'task-1', verdict: 'pass' })).toEqual({
      ok: true,
      id: 'task-1',
      verdict: 'pass',
    });
    expect(parseTeamDispatchReviewArgs({ id: ' task-1 ', verdict: ' changes ', note: '  还差测试  ' })).toEqual({
      ok: true,
      id: 'task-1',
      verdict: 'changes',
      note: '还差测试',
    });
    expect(parseTeamDispatchReviewArgs({ id: 'task-1', verdict: 'pass', note: '   ' })).toEqual({
      ok: true,
      id: 'task-1',
      verdict: 'pass',
    });
    expect(parseTeamDispatchReviewArgs({ id: 'task-1', verdict: 'pass', note: null })).toEqual({
      ok: true,
      id: 'task-1',
      verdict: 'pass',
    });
    expect(parseTeamDispatchReviewArgs({ id: 'task-1', verdict: 'changes', note: 'a\nb\tc' })).toMatchObject({
      ok: true,
      note: 'a\nb\tc',
    });
    expect(parseTeamDispatchReviewArgs({ id: 'task-1', verdict: 'pass', note: 'x'.repeat(1000) })).toMatchObject({
      ok: true,
    });
    const bad: unknown[] = [
      null,
      [],
      {},
      { id: '', verdict: 'pass' },
      { id: 'task-1' },
      { id: 'task-1', verdict: 'approved' },
      { id: 'task-1', verdict: 'pass', runId: 'run-x' },
      { id: 'task-1', verdict: 'changes' },
      { id: 'task-1', verdict: 'changes', note: '   ' },
      { id: 'task-1', verdict: 'pass', note: 7 },
      { id: 'task-1', verdict: 'pass', note: 'x'.repeat(1001) },
      { id: 'task-1', verdict: 'pass', note: 'bad\rchar' },
      { id: 'task-1', verdict: 'pass', note: 'bad\u0007char' },
    ];
    for (const raw of bad) expect(parseTeamDispatchReviewArgs(raw)).toEqual({ ok: false });
  });

  it('parses task_propose_change arguments strictly (field-target matrix, reason, discussedBy)', () => {
    expect(
      parseTeamDispatchProposalArgs({
        id: 'task-1',
        field: 'title',
        to: ' 新标题 ',
        reason: ' 名字不清楚 ',
        discussedBy: ['p1', 'p2', 'p1'],
      })
    ).toEqual({
      ok: true,
      id: 'task-1',
      field: 'title',
      to: '新标题',
      reason: '名字不清楚',
      discussedBy: ['p1', 'p2'],
    });
    expect(
      parseTeamDispatchProposalArgs({ id: 'task-1', field: 'description', to: '   ', reason: 'r', discussedBy: [] })
    ).toEqual({ ok: true, id: 'task-1', field: 'description', to: null, reason: 'r', discussedBy: [] });
    expect(
      parseTeamDispatchProposalArgs({ id: 'task-1', field: 'move', to: ' task-0 ', reason: 'r', discussedBy: [] })
    ).toEqual({ ok: true, id: 'task-1', field: 'move', to: 'task-0', reason: 'r', discussedBy: [] });
    expect(
      parseTeamDispatchProposalArgs({ id: 'task-1', field: 'move', to: null, reason: 'r', discussedBy: [] })
    ).toEqual({ ok: true, id: 'task-1', field: 'move', to: null, reason: 'r', discussedBy: [] });
    const del = parseTeamDispatchProposalArgs({ id: 'task-1', field: 'delete', reason: 'r', discussedBy: [] });
    expect(del).toEqual({ ok: true, id: 'task-1', field: 'delete', reason: 'r', discussedBy: [] });
    expect('to' in (del as object)).toBe(false);

    const bad: unknown[] = [
      null,
      {},
      { id: 'task-1', field: 'title', to: 'x', reason: 'r', discussedBy: [], extra: 1 },
      { id: 'task-1', field: 'status', to: 'x', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'title', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'title', to: '   ', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'title', to: 'x'.repeat(201), reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'title', to: 'a\nb', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'description', to: 'x'.repeat(4001), reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'description', to: 7, reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'move', to: 'has space', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'delete', to: 'task-2', reason: 'r', discussedBy: [] },
      { id: 'task-1', field: 'delete', reason: '', discussedBy: [] },
      { id: 'task-1', field: 'delete', reason: '   ', discussedBy: [] },
      { id: 'task-1', field: 'delete', reason: 'x'.repeat(501), discussedBy: [] },
      { id: 'task-1', field: 'delete', reason: 'line\nbreak', discussedBy: [] },
      { id: 'task-1', field: 'delete', reason: 'r' },
      { id: 'task-1', field: 'delete', reason: 'r', discussedBy: 'p1' },
      { id: 'task-1', field: 'delete', reason: 'r', discussedBy: [''] },
      {
        id: 'task-1',
        field: 'delete',
        reason: 'r',
        discussedBy: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'],
      },
    ];
    for (const raw of bad) expect(parseTeamDispatchProposalArgs(raw)).toEqual({ ok: false });
  });

  it('normalizes proposal results and renders review / proposal texts', () => {
    expect(normalizeTeamDispatchProposalResult({ id: 'q-card-1', taskId: 'task-1', field: 'delete' })).toEqual({
      id: 'q-card-1',
      taskId: 'task-1',
      field: 'delete',
    });
    for (const raw of [
      null,
      {},
      { id: 'q', taskId: 'task-1', field: 'status' },
      { id: '', taskId: 'task-1', field: 'title' },
      { id: 'q', taskId: '', field: 'title' },
    ]) {
      expect(normalizeTeamDispatchProposalResult(raw)).toBeNull();
    }

    const passed = teamDispatchReviewText({
      task: makeTask({ id: 'task-1', status: 'completed', reviewState: 'passed', reviewRound: 1 }),
    });
    expect(passed).toContain('审查通过');
    expect(passed).toContain('id=task-1');
    const back = teamDispatchReviewText({
      task: makeTask({ id: 'task-1', status: 'in_progress', reviewState: 'changes', reviewRound: 1 }),
    });
    expect(back).toContain('已退回修改（第 1 轮，卡片已经退回给负责人修改）');
    const escalated = teamDispatchReviewText({
      task: makeTask({ id: 'task-1', status: 'in_progress', reviewState: 'changes', reviewRound: 2 }),
    });
    expect(escalated).toContain('已退回修改（第 2 轮，已经退回两次，接下来由用户决定是否继续）');

    const proposed = teamDispatchProposalText({ id: 'q-1', taskId: 'task-1', field: 'move' });
    expect(proposed).toContain('已送出改动提议（换父卡片）');
    expect(proposed).toContain('卡片 id=task-1');
    expect(proposed).toContain('提议编号=q-1');
    expect(proposed).toContain('按「同意」');
    expect(proposed).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
  });
});
