// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideoJobs, type VideoJob, type VideoJobsOptions, type VideoRun } from '../../src/main/videoGen/jobs';
import { createVideoToolsDelivery } from '../../src/main/videoGen/mcpLaunch';
import { createHostMcp } from '../../src/main/appTools/mcpServer';
import { parseVideoAction, VIDEO_SERVER, VIDEO_TOOLS } from '../../src/shared/videoGen/tool';

const KEY = 'test-key-0000';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(16)]);
const SETTINGS = { enabled: true, vendor: 'minimax', origin: 'https://api.minimaxi.com', model: 'MiniMax-Hailuo-2.3' };

let root: string;
let userData: string;
let run: VideoRun;
let settings: Record<string, unknown>;
let key: string | null;
let body: Buffer;
let posts: { url: string; body: string; disk: string }[];
let onPost: () => Response | Promise<Response>;
let status: string;
const open: { dispose(): Promise<void> }[] = [];
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
const jobsFile = () => join(userData, 'video-gen', 'jobs.json');
const never = new AbortController().signal;

const net = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (init?.method === 'POST') {
    posts.push({ url, body: String(init.body), disk: await readFile(jobsFile(), 'utf8') });
    return onPost();
  }
  if (url.includes('/query/')) return json({ status, file_id: 'f1' });
  if (url.includes('/files/retrieve')) return json({ file: { download_url: 'https://files.example/v.mp4' } });
  return new Response(new Uint8Array(body));
}) as typeof fetch;

function make(over: Partial<VideoJobsOptions> = {}) {
  const jobs = createVideoJobs({
    userDataPath: userData, fetch: net, pollMs: 5, allowed: () => true, ask: async () => 'allowed',
    settings: { read: async () => ({ ok: true, data: settings }) } as unknown as VideoJobsOptions['settings'],
    keys: { getForMain: async () => ({ ok: true, data: key }) } as unknown as VideoJobsOptions['keys'],
    ...over,
  });
  open.push(jobs);
  return jobs;
}
const end = async (jobs: ReturnType<typeof make>, id: string) => {
  await vi.waitFor(async () => expect(['waiting_for_approval', 'generating']).not.toContain((await jobs.status(run, id, 0, never))!.state));
  return (await jobs.status(run, id, 0, never))!;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tellurion-vj-'));
  userData = join(root, 'data');
  await mkdir(join(root, 'team'));
  run = { cwd: join(root, 'team'), runId: 'run-1', channelId: 'ch-1', partnerId: 'p-1' };
  settings = { ...SETTINGS };
  key = KEY;
  body = MP4;
  posts = [];
  onPost = () => json({ task_id: 't1' });
  status = 'Success';
});
afterEach(async () => {
  for (const j of open.splice(0)) await j.dispose();
  await rm(root, { recursive: true, force: true });
});

describe('video jobs', () => {
  it('asks with the whole prompt, saves before it is billed, downloads into the team folder', async () => {
    const settled = vi.fn();
    const ask = vi.fn(async () => 'allowed' as const);
    const jobs = make({ ask, settled });
    const { id } = await jobs.make(run, { prompt: 'a `cat` runs' }, 0, never);
    const out = await end(jobs, id);
    expect(out).toMatchObject({ state: 'done', file: expect.stringMatching(/^generated-videos\/video-.*\.mp4$/) });
    expect(await readFile(join(run.cwd, out.file!))).toEqual(MP4);
    const question = (ask.mock.calls as unknown as [{ runId: string; operation: string; summary: string }][])[0]![0];
    expect(question).toMatchObject({ runId: 'run-1', operation: 'other' });
    expect(question.summary).toContain('aˋcatˋ runs'.replace('aˋ', 'a ˋ'));
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.disk).jobs[0]).toMatchObject({ id, state: 'generating' });
    expect(await readFile(jobsFile(), 'utf8')).not.toContain(KEY);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(await jobs.path(id)).toBe(join(run.cwd, ...out.file!.split('/')));
  });

  it.each([['denied', 'declined'], ['cancelled', 'withdrawn']] as const)('orders nothing when the answer is %s', async (answer, state) => {
    const jobs = make({ ask: async () => answer });
    const { id } = await jobs.make(run, { prompt: 'x' }, 0, never);
    expect((await end(jobs, id)).state).toBe(state);
    expect(posts).toHaveLength(0);
  });

  it('orders nothing when asking fails, or when settings changed meanwhile', async () => {
    const broken = make({ ask: async () => { throw Error('gone'); } });
    expect((await end(broken, (await broken.make(run, { prompt: 'x' }, 0, never)).id)).state).toBe('withdrawn');
    const jobs = make({ ask: async () => { settings = { ...SETTINGS, model: 'MiniMax-Hailuo-02' }; return 'allowed'; } });
    expect((await end(jobs, (await jobs.make(run, { prompt: 'y' }, 0, never)).id)).state).toBe('failed');
    expect(posts).toHaveLength(0);
  });

  it('refuses when it is off, without a key, or outside an allowed folder', async () => {
    await expect(make({ allowed: () => false }).make(run, { prompt: 'x' }, 0, never)).rejects.toThrow(/set up/);
    key = null;
    await expect(make().make(run, { prompt: 'x' }, 0, never)).rejects.toThrow(/set up/);
    key = KEY;
    settings = { enabled: false };
    await expect(make().make(run, { prompt: 'x' }, 0, never)).rejects.toThrow(/set up/);
  });

  it('returns the same job for a repeated request and hides jobs of other channels', async () => {
    status = 'Processing';
    const jobs = make();
    const [a, b] = await Promise.all([jobs.make(run, { prompt: 'x' }, 0, never), jobs.make(run, { prompt: 'x' }, 0, never)]);
    expect(b.id).toBe(a.id);
    expect(await jobs.status({ ...run, channelId: 'other' }, a.id, 0, never)).toBeNull();
    expect(await jobs.recent({ ...run, channelId: 'other' })).toEqual([]);
    status = 'Success';
    expect((await end(jobs, a.id)).state).toBe('done');
    expect(posts).toHaveLength(1);
  });

  it('flags an order whose reply was lost, so nobody pays twice by accident', async () => {
    onPost = () => { throw Error('socket'); };
    const jobs = make();
    const { id } = await jobs.make(run, { prompt: 'x' }, 0, never);
    expect((await end(jobs, id)).message).toMatch(/may still have gone through/);
    expect((await jobs.list())[0]).toMatchObject({ state: 'failed', check: true });
  });

  it('after a restart: follows paid orders, withdraws questions, never reorders', async () => {
    const job = (id: string, more: Partial<VideoJob>): VideoJob => ({ id, state: 'generating', vendor: 'minimax', origin: SETTINGS.origin,
      model: SETTINGS.model, cwd: run.cwd, channelId: 'ch-1', partnerId: 'p-1', prompt: id, at: Date.now(), ...more });
    await mkdir(join(userData, 'video-gen'), { recursive: true });
    await writeFile(jobsFile(), JSON.stringify({ version: 1, jobs: [job('paid', { task: 'v1:t9' }), job('asked', { state: 'waiting_for_approval' }), job('unsure', {})] }));
    const jobs = make();
    await jobs.ready;
    expect((await end(jobs, 'paid')).state).toBe('done');
    expect((await end(jobs, 'asked')).state).toBe('withdrawn');
    expect((await end(jobs, 'unsure')).message).toMatch(/provider console/);
    expect(posts).toHaveLength(0);
  });

  it('sets a damaged list aside instead of overwriting it', async () => {
    await mkdir(join(userData, 'video-gen'), { recursive: true });
    await writeFile(jobsFile(), '{oops');
    const jobs = make();
    await end(jobs, (await jobs.make(run, { prompt: 'x' }, 0, never)).id);
    const bad = (await readdir(join(userData, 'video-gen'))).find(f => f.endsWith('.bad'))!;
    expect(await readFile(join(userData, 'video-gen', bad), 'utf8')).toBe('{oops');
  });

  it('does not keep an error page as a video', async () => {
    body = Buffer.from('<html>expired</html>');
    const jobs = make();
    const { id } = await jobs.make(run, { prompt: 'x' }, 0, never);
    expect(await end(jobs, id)).toMatchObject({ state: 'failed', message: expect.stringContaining('v1:t1') });
    expect(await readdir(join(run.cwd, 'generated-videos'))).toEqual([]);
  });

  it('does not save through a linked output folder', async () => {
    await mkdir(join(root, 'elsewhere'));
    await symlink(join(root, 'elsewhere'), join(run.cwd, 'generated-videos'), 'junction');
    const jobs = make();
    const { id } = await jobs.make(run, { prompt: 'x' }, 0, never);
    expect((await end(jobs, id)).state).toBe('failed');
    expect(await readdir(join(root, 'elsewhere'))).toEqual([]);
  });

  it('only takes frames that are images inside the team folder, and sends the approved bytes', async () => {
    await writeFile(join(root, 'secret.png'), PNG);
    await writeFile(join(run.cwd, 'fake.png'), 'text');
    await writeFile(join(run.cwd, 'a.png'), PNG);
    const jobs = make({ ask: async () => { await writeFile(join(run.cwd, 'a.png'), 'swapped'); return 'allowed'; } });
    for (const f of ['../secret.png', join(root, 'secret.png'), 'fake.png', 'missing.png']) {
      await expect(jobs.make(run, { prompt: 'x', first_frame_image: f }, 0, never)).rejects.toThrow(/inside the task folder/);
    }
    const { id } = await jobs.make(run, { prompt: 'x', first_frame_image: 'a.png' }, 0, never);
    expect((await end(jobs, id)).state).toBe('done');
    expect(posts[0]!.body).toContain(PNG.toString('base64'));
  });
});

describe('video tools', () => {
  it('parses strictly', () => {
    expect(parseVideoAction('make_video', { prompt: ' hi ', duration: 6 })).toEqual({ name: 'make_video', request: { prompt: 'hi', duration: 6 } });
    for (const bad of [{}, { prompt: '' }, { prompt: 'x'.repeat(1001) }, { prompt: 'a\u202eb' }, { prompt: 'x', model: 'y' }, { prompt: 'x', duration: 1.5 }, { prompt: 'x', ratio: '2:1' }]) {
      expect(parseVideoAction('make_video', bad)).toBeNull();
    }
    expect(parseVideoAction('video_status', { id: '../x' })).toBeNull();
    expect(parseVideoAction('rm', {})).toBeNull();
  });

  it('carries a call end to end, stops when switched off, and dies with the run', async () => {
    let on = true;
    const tools = createVideoToolsDelivery({
      execPath: process.execPath, isPackaged: false, resourcesPath: root, appPath: root, jobs: make(), waitMs: 2000,
      settings: { read: async () => ({ ok: true, data: settings }) } as never, keys: { has: async () => key !== null } as never,
    });
    const launched = (await tools.launch(run, async () => on))!;
    const mcp = await createHostMcp({ server: VIDEO_SERVER, tools: VIDEO_TOOLS, accepts: (n, a) => parseVideoAction(n, a) !== null, timeoutMs: 5000 },
      launched.config.env as unknown as NodeJS.ProcessEnv, run.cwd);
    const call = async (name: string, args: unknown) => {
      const r = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as { result: { content: { text: string }[] } };
      return JSON.parse(r.result.content[0]!.text);
    };
    const made = await call('make_video', { prompt: 'x' });
    expect(made).toMatchObject({ ok: true, data: { id: expect.any(String) } });
    await vi.waitFor(async () => expect(await call('video_status', { id: made.data.id })).toMatchObject({ data: { state: 'done' } }));
    expect((await call('video_status', {})).data.videos).toHaveLength(1);
    expect(await call('video_status', { id: '0'.repeat(36) })).toEqual({ ok: false, code: 'NOT_FOUND' });
    on = false;
    expect(await call('make_video', { prompt: 'y' })).toEqual({ ok: false, code: 'FORBIDDEN' });
    launched.dispose();
    expect(await call('video_status', {})).toEqual({ ok: false, code: 'UNAVAILABLE' });
    on = true;
    key = null;
    expect(await tools.launch(run, async () => on)).toBeNull();
    tools.dispose();
  });
});
