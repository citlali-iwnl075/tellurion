// @vitest-environment node
import { existsSync, realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startLocal, type LocalClient } from '../../../protocol/local.mjs';
import type { WorkspaceChangeContext } from '../../../protocol/providers.mjs';
import { checkpointWorkspace } from '../../src/main/revisions/agentCheckpoint';
import { officeWorkspace, type RevisionContext } from '../../src/main/revisions/office';
import { createWorkspace, resolveWorkspacePath } from '../../src/main/workspace';
import { makeDocx } from '../knowledge/fixtures';
import { makePptx, makeXlsx } from './fixtures';

let dir: string, root: string, profile: string;
let ctx: RevisionContext;
let running = true;
let mode = 'ask';
let workspaceExtraDirs: string[] = [];
const file = '记录.docx';
const first = makeDocx(['原文']);
const second = makeDocx(['伙伴修改']);
const mockRequest = vi.fn(async (endpoint: string, _method?: string, body?: { runId: string }) => {
  if (endpoint === '/v1/channels') return { items: [{ kind: 'team', teamId: 'team', id: 'main', workspaceDir: root, workspaceExtraDirs, filePolicy: mode }] };
  if (endpoint === '/v1/internal/file-edits/check' && running && body?.runId === 'run') return { conflicts: [] };
  throw Error('no active run');
});
const entry = (p: string) => ({ rel: p, abs: join(root, p), raw: p });
function input(files: string[] | null, extra?: Partial<WorkspaceChangeContext>): WorkspaceChangeContext {
  return { cwd: root, runId: 'run', channelId: 'main', filePolicy: 'ask', targets: files?.map(entry) ?? null, ...extra };
}
it('S399 parallel checkpoints bind the team through the active direct member, without enabling manual direct access', async () => {
  const items = [
    {kind:'team',teamId:'t',id:'main',memberIds:['claude'],workspaceDir:root,filePolicy:'ask'},
    {kind:'direct',teamId:'t',id:'direct',partnerId:'claude'},
  ];
  const client = {request:async () => ({items})} as unknown as LocalClient;
  const parallel = {...ctx, client:()=>client};
  expect(await officeWorkspace(parallel,'direct')).toBeNull();
  const current = await officeWorkspace(parallel,'direct',root);
  expect(current?.root).toBe(root);
  items[0].memberIds = [];
  expect(await current?.current()).toBe(false);
  expect(await officeWorkspace(parallel,'direct',root)).toBeNull();
});

const checkpoint = (files: string[] | null, extra?: Partial<WorkspaceChangeContext>) => checkpointWorkspace(ctx, input(files, extra));

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'tellurion-checkpoint-'));
  root = join(dir, 'work');
  profile = join(dir, 'data');
  await fs.mkdir(root);
  await fs.writeFile(join(root, file), first);
  running = true;
  mode = 'ask';
  workspaceExtraDirs = [];
  mockRequest.mockClear();
  const service = { request: mockRequest } as unknown as LocalClient;
  const workspace = createWorkspace({ isPackaged: false, execPath: process.execPath, home: dir, userData: profile, documents: join(dir, 'documents') });
  ctx = { userDataPath: profile, workspace: () => workspace, client: () => service };
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (dirname(dir) === tmpdir() && basename(dir).startsWith('tellurion-checkpoint-')) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it('S346: an extra document has separate checkpoints and revocation blocks the next save', async () => {
  const extra = join(dir,'other');
  const path = join(extra,file);
  await fs.mkdir(extra);
  await fs.writeFile(path,second);
  const change = {cwd:extra, targets:[{raw:path,abs:path,rel:file}]};
  expect(await checkpoint([],change)).toBe('blocked');
  workspaceExtraDirs = [extra];
  expect(await checkpoint([],change)).toBe('saved');
  expect((await officeWorkspace(ctx,'main'))?.root).toBe(root);
  const scoped = await officeWorkspace(ctx,'main',extra);
  expect(scoped?.root).toBe(extra);
  workspaceExtraDirs = [];
  expect(await scoped?.current()).toBe(false);
  expect(await checkpoint([],change)).toBe('blocked');
});

it('saves existing originals in a mixed batch without reading an unrelated file or creating placeholders', async () => {
  const originals = [file, '财务.XLSX', '图.pptx'];
  await fs.writeFile(join(root, originals[1]), makeXlsx([{ name: '表', rows: [['2']] }]));
  await fs.writeFile(join(root, originals[2]), makePptx([['第一页']]));
  await fs.writeFile(join(root, 'other.docx'), second);
  expect(await checkpoint(['README.md'])).toBe('unchanged');
  expect(mockRequest).not.toHaveBeenCalled();
  expect(await checkpoint(['README.md', ...originals, file, 'new.docx'])).toBe('saved');
  expect(await checkpoint(originals)).toBe('unchanged');
  const ws = (await officeWorkspace(ctx, 'main'))!;
  const all = await ws.store.files(root);
  if (!all.ok) throw Error(all.code);
  expect(all.data.map(i => i.relativePath).sort()).toEqual(originals.sort());
  expect(all.data.every(f => f.count === 1 && f.latest.source === 'agent')).toBe(true);
  expect(existsSync(join(root, 'new.docx'))).toBe(false);
  expect(await fs.readFile(join(root, file))).toEqual(first);
});

it('blocks invalid scope, cancelled or stale runs, unsafe aliases, malformed batches and changed permission', async () => {
  expect(await checkpoint([file], { channelId: 'unknown' })).toBe('blocked');
  expect(await checkpoint([file], { cwd: dir })).toBe('blocked');
  expect(await checkpoint([file], { signal: AbortSignal.abort() })).toBe('blocked');
  expect(await checkpoint([file], { filePolicy: 'auto-edit' })).toBe('blocked');
  expect(await checkpoint(['../other.docx'])).toBe('blocked');
  expect(await checkpoint([file], { targets: [{ ...entry(file), raw: 'alias.docx' }] })).toBe('blocked');
  expect(await checkpoint([file], { targets: [{ ...entry(file), abs: join(dir, file) }] })).toBe('blocked');
  expect(await checkpoint([])).toBe('blocked');
  expect(await checkpoint(Array(33).fill(file))).toBe('blocked');
  running = false;
  expect(await checkpoint([file])).toBe('blocked');
  expect(existsSync(profile)).toBe(false);
});

it('rechecks the run and both sides of a move after a queued write', async () => {
  const oldRequest = mockRequest.getMockImplementation()!;
  let checks = 0;
  const replacement = join(root, 'dest.docx');
  mockRequest.mockImplementation(async (...args) => {
    if (args[0] === '/v1/internal/file-edits/check' && ++checks === 2) await fs.writeFile(replacement, second);
    return oldRequest(...args);
  });
  try {
    expect(await checkpoint([file, 'dest.docx'])).toBe('blocked');
    expect(await fs.readFile(replacement)).toEqual(second);
    expect(await fs.readFile(join(root, file))).toEqual(first);
  } finally { mockRequest.mockImplementation(oldRequest); }
});

it('only protects registered files for opaque commands, deduplicates repeats and skips large registries', async () => {
  await fs.writeFile(join(root, 'not-registered.docx'), second);
  expect(await checkpoint(null)).toBe('unchanged');
  const ws = (await officeWorkspace(ctx, 'main'))!;
  expect((await ws.store.snapshot(root, file, 'user')).ok).toBe(true);
  await fs.writeFile(join(root, file), second);
  expect(await checkpoint(null)).toBe('saved');
  expect(await checkpoint(null)).toBe('unchanged');
  expect(await ws.store.files(root)).toEqual({ ok: true, data: [{ count: 2, relativePath: file, latest: expect.objectContaining({ source: 'agent' }) }] });
  const folder = join(profile, 'revisions');
  const project = join(folder, (await fs.readdir(folder))[0]);
  for (let i = 0; i < 50; i++) await fs.mkdir(join(project, String(i).padStart(64, '0')));
  await fs.writeFile(join(root, file), first);
  expect(await checkpoint(null)).toBe('partial');
  expect((await ws.store.list(root, file))).toMatchObject({ ok: true, data: [{ source: 'agent' }, { source: 'user' }] });
});

it('does not release an explicit edit when the private store has failed', async () => {
  await fs.mkdir(profile);
  await fs.writeFile(join(profile, 'revisions'), 'unavailable');
  expect(await checkpoint([file])).toBe('blocked');
  expect(await checkpoint(null)).toBe('partial');
  expect(await fs.readFile(join(root, file))).toEqual(first);
});


it('skips oversized command batches before saving anything and keeps explicit edits fail-closed', async () => {
  const other = '表格.xlsx';
  const ws = (await officeWorkspace(ctx, 'main'))!;
  await fs.writeFile(join(root, other), makeXlsx([{ name: '表', rows: [['数量']] }]));
  for (const path of [file, other]) {
    expect((await ws.store.snapshot(root, path, 'user')).ok).toBe(true);
    await fs.truncate(join(root, path), 33 * 1024 * 1024);
  }
  expect(await checkpoint(null)).toBe('partial');
  for (const path of [file, other]) {
    expect(await ws.store.list(root, path)).toMatchObject({ ok: true, data: [{ source: 'user' }] });
  }
  await fs.truncate(join(root, file), 50 * 1024 * 1024 + 1);
  expect(await checkpoint([file])).toBe('blocked');
});

it('stops at the command time limit and denies a revoked run while waiting', async () => {
  const ws = (await officeWorkspace(ctx, 'main'))!;
  expect((await ws.store.snapshot(root, file, 'user')).ok).toBe(true);
  await fs.writeFile(join(root, file), second);
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(2100);
  expect(await checkpoint(null)).toBe('partial');
  clock.mockRestore();
  expect(await ws.store.list(root, file)).toMatchObject({ ok: true, data: [{ source: 'user' }] });
  running = false;
  expect(await checkpoint(null)).toBe('blocked');
});

const exe = resolve('../service/target/debug/tellurion-service.exe');
it.skipIf(process.platform !== 'win32' || !existsSync(exe))('dispatches a real local job to a stub CLI and preserves the original before granting write', async () => {
  const script = join(dir, 'fixture.mjs');
  await fs.writeFile(script, `
    import {createInterface} from 'node:readline';
    import {writeFileSync} from 'node:fs';
    const post=x=>console.log(JSON.stringify(x));
    for await (const line of createInterface({input:process.stdin})) {
      const m=JSON.parse(line);
      if (m.type==='user') post({type:'control_request',request_id:'write',request:{
        subtype:'can_use_tool',tool_name:'Write',input:{file_path:${JSON.stringify(file)},content:'fixture'}}});
      if (m.type==='control_response') {
        const allowed=m.response.response.behavior==='allow';
        if (allowed) writeFileSync(${JSON.stringify(file)},Buffer.from('${second.toString('base64')}','base64'));
        post({type:'result',subtype:'success',is_error:false,result:allowed?'完成':'被拒绝',usage:{input_tokens:1,output_tokens:1}});
      }
    }
  `);
  let c: LocalClient;
  const live: RevisionContext = { ...ctx, client: () => c };
  const before = vi.fn((req: WorkspaceChangeContext) => checkpointWorkspace(live, req));
  c = await startLocal(exe, join(dir, 'service'), {
    demo: true,
    providers: {
      claude: { path: script, model: 'test' }, workspaceCheck: cwd => live.workspace().validateDir(cwd),
      workspaceResolve: resolveWorkspacePath, checkpoint: before,
    },
  });
  try {
    const { team } = await c.request('/v1/teams', 'POST', { requestId: randomUUID(), name: '保护测试', memberIds: ['claude'], firstMessage: null });
    const path = realpathSync(root);
    await c.request(`/v1/teams/${team.teamId}/workspace`, 'PUT', { requestId: randomUUID(), dir: path, mode: 'auto-edit' });
    const room = `/v1/channels/${team.id}/messages` as const;
    await c.request(room, 'POST', { requestId: randomUUID(), text: '改测试文件', recipientIds: ['claude'], draftRevision: null });
    let id = '';
    await vi.waitFor(async () => {
      const reply = (await c.request(room)).items.find(m => m.text === '完成');
      expect(reply).toBeTruthy();
      id = reply!.id;
    }, { timeout: 5000, interval: 50 });
    expect(before).toHaveBeenCalledOnce();
    expect(before.mock.calls[0][0]).toMatchObject({ cwd: path, channelId: team.id, runId: expect.any(String), filePolicy: 'auto-edit' });
    expect(await fs.readFile(join(root, file))).toEqual(second);
    const ws = (await officeWorkspace(live, team.id))!;
    const history = await ws.store.list(root, file);
    if (!history.ok) throw Error(history.code);
    expect(history.data).toHaveLength(1);
    expect(await ws.store.read(root, file, history.data[0].id)).toEqual({ ok: true, data: first });
    const steps = await c.request(`/v1/channels/${team.id}/steps?replyIds=${id}`);
    expect(steps.items[0].steps).toEqual(['provider.request', 'revision.saved', 'provider.reply']);
    expect(await checkpointWorkspace(live, before.mock.calls[0][0])).toBe('blocked');
  } finally { await c.stop(); }
}, 10000);
