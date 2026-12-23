// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SERVER, BROKER_ENV, TOKEN_ENV, parseAction } from '../src/shared/appTools/tool';
import { createActions, createDraftInbox, type CronClient } from '../src/main/appTools/actions';
import { createAppToolsDelivery } from '../src/main/appTools/mcpLaunch';
import { connectMcpStdio } from '../src/main/knowledge/mcpStdio';
import { createAppMcp } from '../src/main/appTools/mcpServer';
import { createToolDelivery, TOOL_DELIVERY_ENV } from '../src/main/toolDelivery';
import { DEFAULT_PARTNER_TOOL_SWITCHES } from '../src/shared/toolDelivery/types';

const ctx = { partnerId: 'codex', channelId: 'here', runId: 'run1', teamChannel: true };
const draft = { name: 'weekly-report', description: '每周总结', content: '整理重点' };
const cron = { name: '提醒', expr: '0 8 * * *', text: '早安', recipientIds: ['p1'] };
const job = { ...cron, channelId: 'here', id: 'current', updatedAt: 14, enabled: true, lastError: 'private' };
const paths = { isPackaged: true, resourcesPath: '/res', appPath: '/app', execPath: process.execPath };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function setup() {
  const request = vi.fn(async (_path: string, method?: string, _body?: unknown): Promise<unknown> => {
    if (method === 'PATCH') return { ...job, enabled: false };
    if (method === 'POST') return job;
    return { items: [job, { ...job, channelId: 'other', id: 'another', name: 'hidden' }] };
  });
  const client = { request } as unknown as CronClient;
  const inbox = createDraftInbox(vi.fn());
  const host = { client: () => client, offer: inbox.offer };
  const authorized = vi.fn(async () => true);
  const delivery = createAppToolsDelivery({ ...paths, ...host });
  cleanup.push(delivery.dispose);
  return { request, host, inbox, authorized, delivery, run: createActions(host, ctx, authorized) };
}

describe('channel-bound app tools', () => {
  it.each([
    ['cron_list', { channelId: 'other' }], ['cron_list', []], ['cron_run', {}],
    ['cron_disable', { id: '../escape', updatedAt: 14 }],
    ['cron_disable', { id: 'current', updatedAt: 14, enabled: true }],
    ['cron_create', { ...cron, channelId: 'other' }], ['cron_create', { ...cron, requestId: 'fake' }],
    ['cron_create', { ...cron, recipientIds: ['a', 'a'] }], ['cron_create', { ...cron, onMissed: 'always' }],
    ['cron_create', { ...cron, recipientIds: Array.from({ length: 13 }, (_, i) => String(i)) }],
    ['cron_create', { ...cron, text: '字'.repeat(22000) }], ['cron_create', { ...cron, name: 'a\nb' }],
    ['skill_draft', { ...draft, path: '/tmp' }], ['skill_draft', { ...draft, name: '../skill' }],
    ['skill_draft', { ...draft, content: '字'.repeat(44000) }],
  ])('rejects bad %s input', (name, args) => {
    expect(parseAction(name, args)).toBeNull();
  });

  it('lists only local metadata and never patches another channel or a stale job', async () => {
    const { run, request } = setup();
    const list = await run({ name: 'cron_list' });
    expect(list).toEqual({ ok: true, data: [expect.objectContaining({ id: 'current', updatedAt: 14 })] });
    expect(JSON.stringify(list)).not.toMatch(/hidden|private|早安/);
    expect(await run({ name: 'cron_disable', id: 'another', updatedAt: 14 })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run({ name: 'cron_disable', id: 'current', updatedAt: 13 })).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(request.mock.calls.every(c => c.length === 1)).toBe(true);
    await run({ name: 'cron_disable', id: 'current', updatedAt: 14 });
    expect(request).toHaveBeenLastCalledWith('/v1/cron/jobs/current', 'PATCH', {
      requestId: expect.any(String), enabled: false, expectedUpdatedAt: 14,
    });
  });

  it('checks the switch again after the list read before a mutation', async () => {
    const { run, authorized, request } = setup();
    authorized.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await run({ name: 'cron_disable', id: 'current', updatedAt: 14 })).toMatchObject({ code: 'FORBIDDEN' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('binds the channel, accepts 12 or explicit everyone and reuses receipts after a lost reply', async () => {
    const { run, request } = setup();
    const recipientIds = Array.from({ length: 12 }, (_, i) => 'user' + i);
    const action = parseAction('cron_create', { ...cron, recipientIds })!;
    request.mockRejectedValueOnce(new Error('private path'));
    expect(await run(action)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await run(action)).toMatchObject({ ok: true });
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
    expect(request).toHaveBeenLastCalledWith('/v1/cron/jobs', 'POST', {
      ...cron, channelId: 'here', requestId: expect.any(String), recipientIds, enabled: true, onMissed: 'skip',
    });
    expect(await run(parseAction('cron_create', { ...cron, recipientIds: [] })!)).toMatchObject({ ok: true });
  });

  it('preserves the local client’s fixed cron errors without forwarding arbitrary messages', async () => {
    const { run, request } = setup();
    request.mockRejectedValueOnce(new Error('INVALID'));
    expect(await run(parseAction('cron_create', cron)!)).toEqual({ ok: false, code: 'INVALID' });
    request.mockRejectedValueOnce(new Error('REVISION_CONFLICT'));
    expect(await run({ name: 'cron_list' })).toEqual({ ok: false, code: 'REVISION_CONFLICT' });
  });

  it('cannot target other partners in private or accidentally broadcast in a team', async () => {
    const { run, host, request, authorized } = setup();
    const direct = createActions(host, { ...ctx, teamChannel: false }, authorized);
    const noIds = parseAction('cron_create', { ...cron, recipientIds: undefined })!;
    expect(await run(noIds)).toMatchObject({ code: 'INVALID' });
    expect(await direct(parseAction('cron_create', cron)!)).toMatchObject({ code: 'INVALID' });
    expect(request).not.toHaveBeenCalled();
    await direct(noIds);
    expect(request.mock.calls[0][2]).not.toHaveProperty('recipientIds');
  });

  it('only offers a pending draft, never overwrites it or accepts a stale dismissal', async () => {
    const { run, inbox, request } = setup();
    const action = parseAction('skill_draft', draft)!;
    expect(await run(action)).toEqual({ ok: true, data: { status: 'pending_user_confirmation' } });
    const first = inbox.current()!;
    expect(first).toMatchObject({ partnerId: 'codex', channelId: 'here', draft });
    expect(await run(action)).toEqual({ ok: false, code: 'BUSY' });
    expect(inbox.dismiss('stale')).toBe(false);
    expect(inbox.current()).toEqual(first);
    expect(inbox.dismiss(first.id)).toBe(true);
    expect(inbox.current()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('teams and settings are only suggested, one at a time, with checked input', async () => {
    const { run, inbox, request } = setup();
    const bad: [string, unknown][] = [
      ['team_draft', { name: ' ', memberIds: [] }], ['team_draft', { name: 'a\nb', memberIds: [] }], ['team_draft', { name: 'x' }],
      ['team_draft', { name: 'x', memberIds: ['../a'] }], ['team_draft', { name: 'x', memberIds: ['a', 'a'] }], ['team_draft', { name: 'x', memberIds: [], folder: 'C:/' }],
      ['settings_suggest', { page: 'accounts', note: 'x' }], ['settings_suggest', { page: 'skills', note: '' }], ['settings_suggest', { page: 'skills', note: 'x'.repeat(201) }],
      ['settings_suggest', { page: 'skills', note: 'a\u202eb' }],
    ];
    for (const [name, args] of bad) expect(parseAction(name, args)).toBeNull();
    for (const args of [{title:' '}, {title:'x',partnerId:'other'}, {title:'x',text:'send'}, {title:'x'.repeat(81)}]) {
      expect(parseAction('conversation_draft',args)).toBeNull();
    }
    expect(await run(parseAction('conversation_draft',{title:'  分开聊  '})!)).toMatchObject({ok:true});
    expect(inbox.current()).toMatchObject({kind:'conversation',partnerId:'codex',title:'分开聊'});
    inbox.dismiss(inbox.current()!.id);
    expect(await run(parseAction('team_draft', { name: ' 网站改版 ', memberIds: ['claude'] })!)).toMatchObject({ ok: true });
    expect(inbox.current()).toMatchObject({ kind: 'team', partnerId: 'codex', team: { name: '网站改版', memberIds: ['claude'] } });
    const suggest = parseAction('settings_suggest', { page: 'skills', note: '装 PDF 技能' })!;
    expect(await run(suggest)).toEqual({ ok: false, code: 'BUSY' });
    inbox.dismiss(inbox.current()!.id);
    expect(await run(suggest)).toMatchObject({ ok: true });
    expect(inbox.current()).toMatchObject({ kind: 'settings', page: 'skills', note: '装 PDF 技能' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('MCP loopback and delivery', () => {
  it('frames actual stdio requests across chunks, skips notifications and recovers from malformed JSON', async () => {
    const { delivery, authorized } = setup();
    const launch = (await delivery.launch(process.cwd(), ctx, authorized))!;
    const mcp = await createAppMcp(launch.config.env);
    const lines = [
      'broken',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cron_list' } }),
    ].join('\r\n');
    async function* input() { yield lines.slice(0, 20); yield lines.slice(20); }
    let output = '';
    await connectMcpStdio(mcp, input(), { write: chunk => { output += chunk; } });
    const replies = output.trim().split('\n').map(line => JSON.parse(line));
    expect(replies.map(r => r.id)).toEqual([null, 1, 2, 3]);
    expect(replies[0].error.code).toBe(-32700);
    expect(replies[1].result.serverInfo.name).toBe('tellurion_app');
    expect(replies[2].result.tools.map((t: { name: string }) => t.name)).toEqual([
      'cron_list', 'cron_create', 'cron_disable', 'skill_draft', 'conversation_draft', 'team_draft', 'settings_suggest', 'office_create',
    ]);
    expect(replies[3].result.isError).toBe(false);
  });

  it('checks bearer, cwd, origin, switch and teardown on a real loopback listener', async () => {
    const { delivery, authorized, request } = setup();
    const launch = (await delivery.launch(process.cwd(), ctx, authorized))!;
    expect(launch.config.args).toEqual([join('/res', 'mcp', 'appToolsMcp.js')]);
    const env = launch.config.env;
    const server = await createAppMcp(env);
    const call = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cron_list' } };
    expect(await server.handle({ jsonrpc: '2.0', method: 'tools/call', params: call.params })).toBeUndefined();
    const invoke = (token: string, cwd: string, origin = false) => fetch(env[BROKER_ENV] + '/call', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
        ...(origin ? { Origin: 'https://example.org' } : {}) },
      body: JSON.stringify({ cwd, name: 'cron_list', arguments: {} }),
    });
    expect((await invoke('wrong', process.cwd())).status).toBe(403);
    expect((await invoke(env[TOKEN_ENV], '/wrong')).status).toBe(400);
    expect((await invoke(env[TOKEN_ENV], process.cwd(), true)).status).toBe(403);
    expect(request).not.toHaveBeenCalled();
    expect(await server.handle(call)).toMatchObject({ result: { isError: false } });
    authorized.mockResolvedValue(false);
    expect(JSON.stringify(await server.handle(call))).toContain('FORBIDDEN');
    launch.dispose();
    expect(JSON.stringify(await server.handle(call))).toContain('UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('requires both gates and a complete run, scopes workspace tools and revokes on dispose', async () => {
    const { delivery } = setup();
    const cwd = await mkdtemp(join(tmpdir(), 'tellurion-app-tools-'));
    const userDataPath = await mkdtemp(join(tmpdir(), 'tellurion-app-user-'));
    cleanup.push(async () => {
      for (const dir of [cwd, userDataPath]) await rm(dir, { recursive: true, force: true });
    });
    const env = { [TOOL_DELIVERY_ENV]: '0' };
    const switches = { ...DEFAULT_PARTNER_TOOL_SWITCHES, skills: false, knowledge: false, teamStatus: false };
    const { prepareRun } = createToolDelivery({
      ...paths, userDataPath, env, settingsStore: { partner: async () => switches },
      appTools: delivery, skillStore: { list: vi.fn() }, rootsStore: { list: vi.fn() },
    });
    expect(await prepareRun('codex', cwd, ctx)).toBeNull();
    env[TOOL_DELIVERY_ENV] = '1';
    expect((await prepareRun('codex', cwd, ctx))?.args).toEqual([]);
    switches.appTools = true;
    for (const patch of [{ channelId: '' }, { partnerId: 'other' }, { runId: '' }, { teamChannel: undefined }]) {
      expect((await prepareRun('codex', cwd, { ...ctx, ...patch }))?.args).toEqual([]);
    }
    const prepared = (await prepareRun('codex', cwd, { ...ctx, workspaceDir: cwd }))!;
    expect(prepared.allowedTools).toEqual(['cron_list', 'cron_create', 'cron_disable', 'skill_draft', 'conversation_draft', 'team_draft', 'settings_suggest', 'office_create'].map(n => 'mcp__tellurion_app__' + n));
    const mcp = await createAppMcp(prepared.codexServers![APP_SERVER].env, cwd);
    expect(await readdir(cwd)).toEqual([]);
    await prepared.dispose!();
    expect(JSON.stringify(await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cron_list' } }))).toContain('UNAVAILABLE');
    const temp = (await prepareRun('codex', cwd, ctx))!;
    expect(temp.args.join(' ')).toContain(TOKEN_ENV + '_FILE');
    expect(temp.args.join(' ')).not.toContain(TOKEN_ENV + '=');
    await temp.dispose!();
    expect(await readdir(cwd)).toEqual([]);
  });
});
