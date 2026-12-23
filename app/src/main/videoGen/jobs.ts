// S416 (#57): videos asked for by partners. The user approves each one, then the job belongs to
// the app and not to the run: it is written to disk before anything is billed, and a restart
// picks up polling where it left off, so a paid video is never lost or ordered twice.
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameWithRetry } from '../fsRetry';
import type { ApprovalOutcome, CliApprovalQuestion } from '../cliApprovals';
import { VIDEO_VENDOR_NAMES, videoGenConfigFrom, videoModelSpec } from '../../shared/videoGen/config';
import { checkVideoRequest, createVideoTask, queryVideoTask, VideoGenError } from '../../shared/videoGen/core';
import { VIDEO_OUTPUT_DIR, type VideoJobState, type VideoJobView } from '../../shared/videoGen/tool';
import type { VideoDeps, VideoGenConfig, VideoRequest, VideoVendor } from '../../shared/videoGen/types';
import { VIDEO_GEN_DIR, type VideoKeyStore } from './keyStore';
import type { VideoSettingsStore } from './settingsStore';

export const VIDEO_JOBS_FILE = 'jobs.json';
const POLL_MS = 10_000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000; // vendors drop finished files after about a day
const MAX_JOBS = 50;
const MAX_ACTIVE = 4;
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_VIDEO = 1024 * 1024 * 1024;

export interface VideoRun { cwd: string; runId: string; channelId: string; partnerId: string }

export interface VideoJob {
  id: string;
  state: VideoJobState;
  vendor: VideoVendor;
  origin: string;
  model: string;
  endpoint?: string;
  /** Absent while `generating` means the order was being sent. */
  task?: string;
  cwd: string;
  channelId: string;
  partnerId: string;
  prompt: string;
  at: number;
  file?: string;
  message?: string;
}

export interface VideoJobsOptions {
  userDataPath: string;
  settings: Pick<VideoSettingsStore, 'read'>;
  keys: Pick<VideoKeyStore, 'getForMain'>;
  ask(question: CliApprovalQuestion): Promise<ApprovalOutcome>;
  /** The team folder must still be allowed, now and when the file is saved. */
  allowed(dir: string): boolean;
  settled?(job: VideoJob): void;
  fetch?: typeof fetch;
  now?: () => number;
  pollMs?: number;
}

const running = (j: VideoJob) => j.state === 'waiting_for_approval' || j.state === 'generating';
const texts = {
  UNSURE: 'Tellurion closed while the order was being sent. Check the provider console before asking for this video again.',
  SETTINGS: 'The video settings changed before this was approved. Ask again.',
  EXPIRED: 'The provider did not finish this video within a day.',
  SAVE: 'The video was generated but could not be saved in the task folder.',
};

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function imageType(b: Buffer) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Read now, send later: what was approved is what gets uploaded. */
async function readFrame(cwd: string, value: string) {
  const bad = new VideoGenError('The frame must be a PNG, JPEG or WebP image of at most 10 MB inside the task folder.');
  try {
    const root = await fs.realpath(cwd);
    const path = await fs.realpath(resolve(root, /^file:/i.test(value) ? fileURLToPath(value) : value));
    if (!inside(root, path) || (await fs.stat(path)).size > MAX_IMAGE) throw bad;
    const bytes = await fs.readFile(path);
    const type = imageType(bytes);
    if (!type || bytes.length > MAX_IMAGE) throw bad;
    return { name: relative(root, path).split(sep).join('/'), data: `data:${type};base64,${bytes.toString('base64')}` };
  } catch { throw bad; }
}

function parseJob(v: unknown): VideoJob | null {
  const j = v as VideoJob;
  const texty = [j?.id, j?.origin, j?.model, j?.cwd, j?.channelId, j?.partnerId, j?.prompt].every(x => typeof x === 'string' && x !== '');
  const known = ['waiting_for_approval', 'generating', 'done', 'failed', 'declined', 'withdrawn'].includes(j?.state);
  return texty && known && (j.vendor === 'minimax' || j.vendor === 'ark') && Number.isFinite(j.at) ? j : null;
}

export function createVideoJobs(options: VideoJobsOptions) {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? POLL_MS;
  const net = options.fetch ?? globalThis.fetch;
  const deps: VideoDeps = { fetch: net, now, sleep: ms => new Promise(r => setTimeout(r, ms)) };
  const file = join(options.userDataPath, VIDEO_GEN_DIR, VIDEO_JOBS_FILE);
  const life = new AbortController();
  const waiters = new Set<() => void>();
  let jobs: VideoJob[] = [];
  let tail: Promise<unknown> = Promise.resolve();

  function save() {
    const text = JSON.stringify({ version: 1, jobs });
    const next = tail.then(async () => {
      await fs.mkdir(join(options.userDataPath, VIDEO_GEN_DIR), { recursive: true });
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
        await renameWithRetry(fs, temp, file);
      } catch (e) {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        throw e;
      }
    });
    tail = next.catch(() => undefined);
    return next;
  }

  async function update(job: VideoJob, patch: Partial<VideoJob>) {
    const was = running(job);
    Object.assign(job, patch);
    const saved = save();
    for (const wake of waiters) wake();
    if (was && !running(job)) {
      try { options.settled?.(job); } catch { /* a notification never changes the result */ }
    }
    return saved;
  }
  const finish = (job: VideoJob, state: VideoJobState, message?: string) =>
    update(job, { state, ...(message ? { message } : {}) }).catch(() => undefined);

  /** Sleeps, but not past dispose(). */
  const pause = (ms: number) => new Promise<void>(done => {
    const end = () => { clearTimeout(timer); life.signal.removeEventListener('abort', end); done(); };
    const timer = setTimeout(end, ms);
    timer.unref?.();
    life.signal.addEventListener('abort', end, { once: true });
  });

  async function config(job: VideoJob): Promise<VideoGenConfig | null> {
    const key = await options.keys.getForMain(job.vendor);
    return key.ok && key.data ? { origin: job.origin, model: job.model, endpoint: job.endpoint, apiKey: key.data } : null;
  }

  async function download(job: VideoJob, url: string) {
    if (!options.allowed(job.cwd)) throw Error('FOLDER');
    const root = await fs.realpath(job.cwd);
    const dir = join(root, VIDEO_OUTPUT_DIR);
    await fs.mkdir(dir, { recursive: true });
    if (relative(dir, await fs.realpath(dir)) !== '') throw Error('FOLDER');
    const res = await net(url, { signal: AbortSignal.any([life.signal, AbortSignal.timeout(15 * 60_000)]) });
    if (!res.ok || !res.body || (res.url && !res.url.startsWith('https:'))) throw Error('DOWNLOAD');
    const stamp = new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '');
    const name = `video-${stamp}-${randomBytes(3).toString('hex')}.mp4`;
    const part = join(dir, name + '.part');
    const out = await fs.open(part, 'wx', 0o600);
    try {
      let size = 0;
      let head = Buffer.alloc(0);
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_VIDEO) throw Error('DOWNLOAD');
        if (head.length < 8) head = Buffer.concat([head, chunk]).subarray(0, 8);
        await out.write(chunk);
      }
      // An error page is not a video.
      if (head.toString('latin1', 4, 8) !== 'ftyp') throw Error('DOWNLOAD');
      await out.close();
      await renameWithRetry(fs, part, join(dir, name));
    } catch (e) {
      await out.close().catch(() => undefined);
      await fs.rm(part, { force: true }).catch(() => undefined);
      throw e;
    }
    return VIDEO_OUTPUT_DIR + '/' + name;
  }

  async function follow(job: VideoJob, first = true) {
    let misses = 0;
    if (first) await pause(pollMs);
    while (!life.signal.aborted) {
      try {
        const cfg = await config(job);
        // The key may come back; the order is already paid for.
        if (cfg) {
          const state = await queryVideoTask(cfg, job.task!, deps);
          if (state.state === 'failed') return finish(job, 'failed', state.message);
          if (state.state === 'ready') {
            try {
              return await update(job, { state: 'done', file: await download(job, state.url) }).catch(() => undefined);
            } catch {
              if (!life.signal.aborted && ++misses >= 5) return finish(job, 'failed', texts.SAVE + ' Task id: ' + job.task);
            }
          }
        }
      } catch { /* offline or a hiccup at the provider: keep asking */ }
      if (now() - job.at > GIVE_UP_MS) return finish(job, 'failed', texts.EXPIRED);
      await pause(pollMs);
    }
  }

  const ready = (async () => {
    let text: string;
    try { text = await fs.readFile(file, 'utf8'); } catch { return; }
    try {
      const raw = JSON.parse(text) as { version?: unknown; jobs?: unknown };
      if (raw?.version !== 1 || !Array.isArray(raw.jobs)) throw Error('CORRUPT');
      jobs = raw.jobs.map(parseJob).filter(j => j !== null);
    } catch {
      // Task ids of paid videos may be in there: set it aside instead of writing over it.
      await fs.rename(file, file + '.' + now() + '.bad').catch(() => undefined);
      return;
    }
    for (const job of jobs) {
      if (job.state === 'waiting_for_approval') void finish(job, 'withdrawn');
      else if (job.state === 'generating' && !job.task) void finish(job, 'failed', texts.UNSURE);
      else if (job.state === 'generating') void follow(job, false);
    }
  })();

  async function order(job: VideoJob, request: VideoRequest, shown: VideoGenConfig, frames: Map<string, string>, run: VideoRun, summary: string, over: AbortSignal) {
    let outcome: ApprovalOutcome = 'cancelled';
    try {
      outcome = await options.ask({ runId: run.runId, operation: 'other', summary, callId: job.id, signal: over });
    } catch { /* the service refused or is gone: nothing was approved */ }
    if (outcome !== 'allowed') return finish(job, outcome === 'denied' ? 'declined' : 'withdrawn');
    try {
      const settings = await options.settings.read();
      const key = settings.ok && settings.data.vendor ? await options.keys.getForMain(settings.data.vendor) : null;
      const cfg = settings.ok && key?.ok ? videoGenConfigFrom(settings.data, key.data) : null;
      if (!cfg || cfg.model !== shown.model || cfg.origin !== shown.origin || cfg.endpoint !== shown.endpoint || !options.allowed(job.cwd)) {
        return finish(job, 'failed', texts.SETTINGS);
      }
      await update(job, { state: 'generating' }); // on disk before it is billed
      const task = await createVideoTask(cfg, request, job.cwd, { ...deps, imageLoader: async v => {
        const data = frames.get(v);
        if (!data) throw new VideoGenError('Missing frame.');
        return data;
      } });
      await update(job, { task }).catch(() => undefined);
      void follow(job);
    } catch (e) {
      const why = e instanceof VideoGenError ? e.message : 'The video could not be ordered.';
      // Without a reply the provider may still have taken the order.
      return finish(job, 'failed', /^Could not reach|unreadable response|return a task id|HTTP 5/.test(why)
        ? why + ' The order may still have gone through: ask the user to check the provider console before trying again.' : why);
    }
  }

  const mine = (j: VideoJob, run: VideoRun) => j.channelId === run.channelId && relative(j.cwd, run.cwd) === '';
  const answer = ({ id, state, file, message }: VideoJob) => ({ id, state, ...(file ? { file } : {}), ...(message ? { message } : {}) });

  async function wait(job: VideoJob, ms: number, over: AbortSignal) {
    const from = job.state;
    if (!running(job) || ms <= 0) return answer(job);
    await new Promise<void>(done => {
      const end = () => { clearTimeout(timer); waiters.delete(check); over.removeEventListener('abort', end); done(); };
      const check = () => { if (job.state !== from) end(); };
      const timer = setTimeout(end, ms);
      waiters.add(check);
      over.addEventListener('abort', end, { once: true });
      if (over.aborted) end();
    });
    return answer(job);
  }

  return {
    ready,
    /** Refusals throw VideoGenError with a text the partner can act on. */
    async make(run: VideoRun, request: VideoRequest, waitMs: number, over: AbortSignal) {
      await ready;
      const settings = await options.settings.read();
      const key = settings.ok && settings.data.vendor ? await options.keys.getForMain(settings.data.vendor) : null;
      const cfg = settings.ok && key?.ok ? videoGenConfigFrom(settings.data, key.data) : null;
      if (!cfg || !settings.ok || !settings.data.vendor || !options.allowed(run.cwd)) {
        throw new VideoGenError('Video generation is off or not set up. Ask the user to check the video generation settings.');
      }
      const { prompt, resolution, duration } = checkVideoRequest(cfg, request);
      const frames = new Map<string, string>();
      const names: string[] = [];
      for (const value of [request.first_frame_image, request.last_frame_image]) {
        if (!value) continue;
        const frame = await readFrame(run.cwd, value);
        frames.set(value.trim(), frame.data);
        names.push(frame.name);
      }
      const active = jobs.filter(j => running(j) && mine(j, run));
      const twin = active.find(j => j.prompt === prompt && j.model === cfg.model);
      if (twin) return wait(twin, waitMs, over);
      if (active.length >= MAX_ACTIVE) throw new VideoGenError('Too many videos are in progress here. Wait for one to finish.');
      if (over.aborted || life.signal.aborted) throw new VideoGenError('This task is over.');

      const job: VideoJob = {
        id: randomUUID(), state: 'waiting_for_approval', vendor: settings.data.vendor, origin: cfg.origin, model: cfg.model,
        ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}), cwd: run.cwd, channelId: run.channelId, partnerId: run.partnerId,
        prompt, at: now(),
      };
      const plain = (s: string) => s.replace(/`/g, 'ˋ');
      const summary = [
        '**生成视频**', '',
        '- 模型：' + (videoModelSpec(cfg.model)?.label ?? cfg.model),
        `- 规格：${resolution}，${duration} 秒` + (names.length ? '' : '，' + (request.ratio ?? '16:9')),
        ...names.map((n, i) => `- ${i ? '尾帧' : '首帧'}：\`${plain(n)}\`（会传给 ${VIDEO_VENDOR_NAMES[job.vendor]}）`),
        '- 费用：由你的 ' + VIDEO_VENDOR_NAMES[job.vendor] + ' 账号支付', '', '```text', plain(prompt), '```',
      ].join('\n');
      jobs = [job, ...jobs];
      if (jobs.length > MAX_JOBS) jobs = jobs.filter((j, i) => i < MAX_JOBS || running(j));
      void save().catch(() => undefined);
      void order(job, request, cfg, frames, run, summary, over);
      return wait(job, waitMs, over);
    },
    async status(run: VideoRun, id: string, waitMs: number, over: AbortSignal) {
      await ready;
      const job = jobs.find(j => j.id === id && mine(j, run));
      return job ? wait(job, waitMs, over) : null;
    },
    async recent(run: VideoRun) {
      await ready;
      return jobs.filter(j => mine(j, run)).slice(0, 10).map(j => ({ ...answer(j), prompt: j.prompt.slice(0, 80) }));
    },
    async list(): Promise<VideoJobView[]> {
      await ready;
      return jobs.slice(0, 20).map(({ id, state, model, prompt, at, file, message }) => ({
        id, state, model: videoModelSpec(model)?.label ?? model, prompt, at,
        ...(file ? { file: file.split('/').pop() } : {}), ...(message ? { message } : {}),
        ...(state === 'failed' && /provider console|could not be saved/.test(message ?? '') ? { check: true as const } : {}),
      }));
    },
    /** Absolute path of a finished video, for "show in folder". */
    async path(id: string) {
      await ready;
      const job = jobs.find(j => j.id === id && j.state === 'done' && j.file);
      return job ? join(job.cwd, ...job.file!.split('/')) : null;
    },
    async dispose() {
      life.abort();
      await tail;
    },
  };
}

export type VideoJobs = ReturnType<typeof createVideoJobs>;
