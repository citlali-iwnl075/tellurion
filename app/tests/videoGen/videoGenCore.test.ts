// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  createVideoTask,
  describeOutcome,
  describeRecentTasks,
  imageInput,
  parseTaskHandle,
  waitForVideo,
  type VideoDeps,
  type VideoTaskEntry,
} from '../../src/shared/videoGen/core';
import {
  DEFAULT_ARK_VIDEO_MODEL,
  DEFAULT_VIDEO_MODEL,
  VIDEO_MODELS,
  arkApiOrigin,
  arkEndpointFor,
  defaultVideoModel,
  isMiniMaxProvider,
  isVideoProvider,
  miniMaxApiOrigin,
  normalizeVideoGenSettings,
  parseVideoGenSettings,
  videoApiOrigin,
  videoGenConfigFrom,
  videoModelIdFor,
  videoModelSpec,
  videoModelsOf,
} from '../../src/shared/videoGen/config';

type Call = { url: string; init?: RequestInit };

function fakeDeps(responses: Array<(call: Call) => Response>) {
  const calls: Call[] = [];
  let clock = 0;
  const deps: VideoDeps = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(input), init };
      calls.push(call);
      const next = responses.shift();
      if (!next) throw new Error(`unexpected request ${call.url}`);
      return next(call);
    }) as typeof fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { deps, calls };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = { base_resp: { status_code: 0, status_msg: 'success' } };

// Obvious fake key; no real credential is used anywhere in these tests.
const FAKE_KEY = 'test-key-0000';
const v1 = { origin: 'https://api.minimaxi.com', apiKey: FAKE_KEY, model: 'MiniMax-Hailuo-2.3' };
const v2 = { ...v1, model: 'MiniMax-H3' };
const WS = '/ws/project';

describe('videoGen config', () => {
  it('accepts only https MiniMax hosts', () => {
    expect(miniMaxApiOrigin('https://api.minimaxi.com/v1')).toBe('https://api.minimaxi.com');
    expect(miniMaxApiOrigin('https://api.minimax.io/anthropic')).toBe('https://api.minimax.io');
    expect(miniMaxApiOrigin('http://api.minimaxi.com/v1')).toBeNull();
    expect(miniMaxApiOrigin('https://minimaxi.com.evil.example/v1')).toBeNull();
    expect(miniMaxApiOrigin('https://api.openai.com/v1')).toBeNull();
    expect(isMiniMaxProvider({ base_url: '' })).toBe(false);
  });

  it('accepts only https Ark and BytePlus hosts, and matches model to provider', () => {
    expect(arkApiOrigin('https://ark.cn-beijing.volces.com/api/v3')).toBe('https://ark.cn-beijing.volces.com');
    expect(arkApiOrigin('https://ark.ap-southeast.bytepluses.com/api/v3')).toBe(
      'https://ark.ap-southeast.bytepluses.com'
    );
    expect(arkApiOrigin('http://ark.cn-beijing.volces.com/api/v3')).toBeNull();
    expect(arkApiOrigin('https://ark.cn-beijing.volces.com.evil.example/api/v3')).toBeNull();
    expect(isVideoProvider({ base_url: 'https://ark.cn-beijing.volces.com/api/v3' })).toBe(true);
    expect(videoModelSpec('dreamina-seedance-2-0-260128')?.id).toBe('doubao-seedance-2-0-260128');
    expect(videoApiOrigin('https://api.minimaxi.com/v1')).toEqual({
      origin: 'https://api.minimaxi.com',
      vendor: 'minimax',
    });
    expect(videoApiOrigin('https://ark.cn-beijing.volces.com/api/v3')).toEqual({
      origin: 'https://ark.cn-beijing.volces.com',
      vendor: 'ark',
    });
    expect(videoApiOrigin('https://example.org')).toBeNull();
  });

  it('lists the MiniMax and Seedance models with their defaults', () => {
    expect(DEFAULT_VIDEO_MODEL).toBe('MiniMax-Hailuo-2.3');
    expect(DEFAULT_ARK_VIDEO_MODEL).toBe('doubao-seedance-2-0-260128');
    expect(defaultVideoModel('minimax')).toBe(DEFAULT_VIDEO_MODEL);
    expect(defaultVideoModel('ark')).toBe(DEFAULT_ARK_VIDEO_MODEL);
    expect(videoModelsOf('minimax').every((m) => m.api !== 'ark')).toBe(true);
    expect(videoModelsOf('ark').every((m) => m.api === 'ark')).toBe(true);
    expect(videoModelsOf('minimax').length + videoModelsOf('ark').length).toBe(VIDEO_MODELS.length);
    expect(videoModelsOf('ark').length).toBe(5);
    const spec = videoModelSpec('MiniMax-H3');
    expect(spec?.api).toBe('v2');
    expect(spec?.combos['768P']).toContain(15);
    expect(spec?.combos['768P']).not.toContain(3);
    expect(videoModelSpec('nope')).toBeUndefined();
  });

  it('uses the BytePlus model name only on BytePlus origins', () => {
    const spec = videoModelSpec('doubao-seedance-2-0-260128')!;
    expect(videoModelIdFor(spec, 'https://ark.cn-beijing.volces.com')).toBe('doubao-seedance-2-0-260128');
    expect(videoModelIdFor(spec, 'https://ark.ap-southeast.bytepluses.com')).toBe('dreamina-seedance-2-0-260128');
  });

  it('treats a damaged or foreign settings file as off and never stores a key', () => {
    expect(parseVideoGenSettings('not json')).toEqual({ enabled: false });
    expect(parseVideoGenSettings(undefined)).toEqual({ enabled: false });
    const parsed = parseVideoGenSettings(
      JSON.stringify({ enabled: true, model: 'MiniMax-H3', origin: 'https://evil.example', apiKey: FAKE_KEY })
    );
    expect(parsed.origin).toBeUndefined();
    expect(parsed.enabled).toBe(false);
    expect('apiKey' in parsed).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain(FAKE_KEY);
    const mismatch = parseVideoGenSettings(
      JSON.stringify({ enabled: true, model: 'MiniMax-Hailuo-2.3', origin: 'https://ark.cn-beijing.volces.com' })
    );
    expect(mismatch.enabled).toBe(false);
    expect(mismatch.origin).toBeUndefined();
    expect(mismatch.model).toBe('MiniMax-Hailuo-2.3');
    expect(mismatch.vendor).toBe('minimax');
  });

  it('keeps valid settings with their vendor, model, origin and Ark endpoint', () => {
    const minimax = parseVideoGenSettings(
      JSON.stringify({ enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com/v1' })
    );
    expect(minimax).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'MiniMax-H3',
      origin: 'https://api.minimaxi.com',
    });
    const ark = parseVideoGenSettings(
      JSON.stringify({
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedance-2-0-260128',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: 'ep-20261216123456-abcde',
      })
    );
    expect(ark).toEqual({
      enabled: true,
      vendor: 'ark',
      model: 'doubao-seedance-2-0-260128',
      origin: 'https://ark.cn-beijing.volces.com',
      endpoint: 'ep-20261216123456-abcde',
    });
    // A model of the other vendor invalidates the selection.
    expect(
      normalizeVideoGenSettings({
        enabled: true,
        vendor: 'ark',
        model: 'MiniMax-H3',
        origin: 'https://api.minimaxi.com',
      })
    ).toEqual({ enabled: false, vendor: 'ark' });
  });

  it('keeps an Ark endpoint only when it is a valid id on an Ark model', () => {
    const keep = (endpoint: unknown, model = 'doubao-seedance-2-0-260128') =>
      parseVideoGenSettings(JSON.stringify({ enabled: true, model, endpoint })).endpoint;
    expect(keep('ep-20261216123456-abcde')).toBe('ep-20261216123456-abcde');
    expect(keep('doubao-seedance-2-0-260128')).toBeUndefined();
    expect(keep('ep-x')).toBeUndefined();
    expect(keep('ep-20261216123456-abcde', 'MiniMax-H3')).toBeUndefined();
    expect(arkEndpointFor('doubao-seedance-2-0-260128', 'ep-20261216123456-abcde')).toBe('ep-20261216123456-abcde');
    expect(arkEndpointFor('doubao-seedance-2-0-260128', 42)).toBeUndefined();
  });

  it('combines settings with a main-process key into a provider config', () => {
    const settings = parseVideoGenSettings(
      JSON.stringify({ enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' })
    );
    expect(videoGenConfigFrom(settings, FAKE_KEY)).toEqual({
      origin: 'https://api.minimaxi.com',
      apiKey: FAKE_KEY,
      model: 'MiniMax-H3',
      endpoint: undefined,
    });
    expect(videoGenConfigFrom(settings, null)).toBeNull();
    expect(videoGenConfigFrom(settings, '   ')).toBeNull();
    expect(videoGenConfigFrom({ ...settings, enabled: false }, FAKE_KEY)).toBeNull();
    expect(videoGenConfigFrom({ ...settings, model: 'doubao-seedance-2-0-260128' }, FAKE_KEY)).toBeNull();
    expect(videoGenConfigFrom({ ...settings, origin: 'https://ark.cn-beijing.volces.com' }, FAKE_KEY)).toBeNull();
    const arkSettings = parseVideoGenSettings(
      JSON.stringify({
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedance-2-0-260128',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: 'ep-20261216123456-abcde',
      })
    );
    expect(videoGenConfigFrom(arkSettings, FAKE_KEY)).toMatchObject({
      origin: 'https://ark.cn-beijing.volces.com',
      apiKey: FAKE_KEY,
      model: 'doubao-seedance-2-0-260128',
      endpoint: 'ep-20261216123456-abcde',
    });
  });

  it('checks the actual destination and task vendor even when called directly', async () => {
    const { deps, calls } = fakeDeps([]);
    for (const origin of ['https://example.org', 'https://ark.cn-beijing.volces.com', v1.origin + '/proxy']) {
      await expect(createVideoTask({ ...v1, origin }, { prompt: 'x' }, WS, deps)).rejects.toThrow();
    }
    await expect(waitForVideo(v1, 'ark:abc', WS, 0, deps)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('does not echo provider, transport error text or the key', async () => {
    const marker = 'private-marker';
    const { deps } = fakeDeps([
      json({ base_resp: { status_code: 1004, status_msg: marker } }),
      () => {
        throw new Error(marker);
      },
    ]);
    for (let i = 0; i < 2; i++) {
      const attempt = createVideoTask(v1, { prompt: 'x' }, WS, deps);
      await expect(attempt).rejects.toThrow();
      let caught: unknown;
      await attempt.catch((err: unknown) => {
        caught = err;
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain(marker);
      expect((caught as Error).message).not.toContain(FAKE_KEY);
    }
  });

  it('never hands an invalid result URL to a saver', async () => {
    const { deps } = fakeDeps([json({ status: 'succeeded', content: { url: 'file:///fake.mp4' } })]);
    let saves = 0;
    deps.videoSaver = async () => {
      saves++;
      return 'unexpected';
    };
    await expect(waitForVideo(v2, 'v2:abc', WS, 0, deps)).rejects.toThrow();
    expect(saves).toBe(0);
  });

  it('rejects invalid polling budgets before contacting a provider', async () => {
    const { deps, calls } = fakeDeps([]);
    for (const ms of [NaN, Infinity, -1]) await expect(waitForVideo(v1, 'v1:abc', WS, ms, deps)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('never returns a saved file from another workspace for the same task handle', async () => {
    const ready = json({ status: 'succeeded', content: { url: 'https://cdn.example/video.mp4' } });
    const { deps, calls } = fakeDeps([ready, ready]);
    const saved = new Map<string, string>();
    deps.videoSaver = async (_, dir) => dir + '/out.mp4';
    for (const dir of ['/ws/a', '/ws/b', '/ws/a']) {
      await expect(waitForVideo(v2, 'v2:same', dir, 0, deps, saved)).resolves.toMatchObject({ file: dir + '/out.mp4' });
    }
    expect(calls).toHaveLength(2);
  });
});

describe('createVideoTask', () => {
  it('submits a Hailuo text-to-video task on v1', async () => {
    const { deps, calls } = fakeDeps([json({ task_id: '123', ...ok })]);
    const task = await createVideoTask(v1, { prompt: 'a cat surfing' }, WS, deps);
    expect(task).toBe('v1:123');
    expect(calls[0].url).toBe('https://api.minimaxi.com/v1/video_generation');
    expect((calls[0].init?.headers as Record<string, string> | undefined)?.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      model: 'MiniMax-Hailuo-2.3',
      prompt: 'a cat surfing',
      duration: 6,
      resolution: '768P',
    });
  });

  it('rejects unsupported combinations before spending money', async () => {
    const { deps, calls } = fakeDeps([]);
    await expect(createVideoTask(v1, { prompt: 'x', resolution: '1080P', duration: 10 }, WS, deps)).rejects.toThrow(
      /does not support 1080P at 10s/
    );
    await expect(
      createVideoTask({ ...v1, model: 'MiniMax-Hailuo-2.3-Fast' }, { prompt: 'x' }, WS, deps)
    ).rejects.toThrow(/only animates an image/);
    await expect(
      createVideoTask(v1, { prompt: 'x', first_frame_image: 'a.png', last_frame_image: 'b.png' }, WS, deps)
    ).rejects.toThrow(/does not take a last frame/);
    expect(calls).toHaveLength(0);
  });

  it('sends v2 content with a workspace image as first frame', async () => {
    const { deps, calls } = fakeDeps([json({ task_id: 'abc-1' })]);
    const seen: Array<{ value: string; workspaceDir: string }> = [];
    deps.imageLoader = async (value, workspaceDir) => {
      seen.push({ value, workspaceDir });
      return 'data:image/png;base64,AQID';
    };
    const task = await createVideoTask(v2, { prompt: 'zoom out', first_frame_image: 'start.png', duration: 8 }, WS, deps);
    expect(task).toBe('v2:abc-1');
    const body = JSON.parse(String(calls[0].init?.body));
    expect(calls[0].url).toBe('https://api.minimaxi.com/v2/video_generation');
    expect(seen).toEqual([{ value: 'start.png', workspaceDir: WS }]);
    expect(body.content).toEqual([
      { type: 'text', text: 'zoom out' },
      { type: 'image_url', role: 'first_frame', image_url: { url: 'data:image/png;base64,AQID' } },
    ]);
    expect(body.ratio).toBeUndefined();
    expect(body.duration).toBe(8);
  });

  it('explains MiniMax error codes', async () => {
    const { deps } = fakeDeps([json({ base_resp: { status_code: 1008, status_msg: 'insufficient balance' } })]);
    await expect(createVideoTask(v1, { prompt: 'x' }, WS, deps)).rejects.toThrow(/balance is not enough/);
    const v2err = fakeDeps([
      json({ type: 'error', error: { type: 'authorized_error', message: 'invalid key (1004)' } }, 401),
    ]);
    await expect(createVideoTask(v2, { prompt: 'x' }, WS, v2err.deps)).rejects.toThrow(/rejected the API key/);
  });
});

describe('imageInput', () => {
  it('rejects non-file schemes and URL credentials before calling the loader', async () => {
    let loads = 0;
    const loader = async () => {
      loads++;
      return 'unused';
    };
    for (const location of ['https://', 'https://someone@example.org/x', 'data:text/plain,example']) {
      await expect(imageInput(location, WS, loader)).rejects.toThrow(/Unsupported image location/);
    }
    expect(loads).toBe(0);
  });

  it('keeps https URLs, refuses other schemes and delegates workspace files', async () => {
    await expect(imageInput('https://example.com/a.png', WS)).resolves.toBe('https://example.com/a.png');
    await expect(imageInput('http://example.com/a.png', WS)).rejects.toThrow(/Unsupported image location/);
    await expect(imageInput('a.png', WS)).rejects.toThrow(/injected image loader/);
    await expect(
      imageInput('a.png', WS, async (value, dir) => {
        expect(value).toBe('a.png');
        expect(dir).toBe(WS);
        return 'data:image/png;base64,AQID';
      })
    ).resolves.toBe('data:image/png;base64,AQID');
    await expect(imageInput('file:///ws/a%20b.png', WS, async (value) => `loaded:${value}`)).resolves.toBe(
      'loaded:file:///ws/a%20b.png'
    );
  });
});

describe('waitForVideo', () => {
  it('polls a v1 task, retrieves the file and saves it once', async () => {
    const { deps, calls } = fakeDeps([
      json({ status: 'Processing', ...ok }),
      json({ status: 'Success', file_id: '99', video_width: 1366, video_height: 768, ...ok }),
      json({ file: { download_url: 'https://cdn.example.com/v.mp4' }, ...ok }),
    ]);
    const saves: Array<{ url: string; dir: string; prefix: string }> = [];
    deps.videoSaver = async (url, dir, prefix) => {
      saves.push({ url, dir, prefix });
      return `${dir}/${prefix}-1.mp4`;
    };
    const saved = new Map<string, string>();
    const outcome = await waitForVideo(v1, 'v1:123', WS, 60_000, deps, saved);
    expect(outcome.state).toBe('done');
    if (outcome.state !== 'done') return;
    expect(outcome.file).toBe('/ws/project/minimax-video-1.mp4');
    expect(saves).toEqual([{ url: 'https://cdn.example.com/v.mp4', dir: WS, prefix: 'minimax-video' }]);
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.minimaxi.com/v1/query/video_generation?task_id=123',
      'https://api.minimaxi.com/v1/query/video_generation?task_id=123',
      'https://api.minimaxi.com/v1/files/retrieve?file_id=99',
    ]);
    expect(describeOutcome(outcome)).toContain(outcome.file);

    // A second status call reuses the saved file instead of downloading again.
    const fetched = calls.length;
    await expect(waitForVideo(v1, 'v1:123', WS, 60_000, deps, saved)).resolves.toMatchObject({ file: outcome.file });
    expect(saves).toHaveLength(1);
    expect(calls).toHaveLength(fetched);
  });

  it('returns the task id when the wait runs out', async () => {
    const { deps } = fakeDeps([json({ task: { status: 'running' } }), json({ task: { status: 'running' } })]);
    const outcome = await waitForVideo(v2, 'v2:abc', WS, 15_000, deps);
    expect(outcome).toEqual({ state: 'pending', task: 'v2:abc', status: 'running' });
    expect(describeOutcome(outcome)).toContain('aionui_video_status');
  });

  it('reports a failed v2 task', async () => {
    const { deps } = fakeDeps([json({ task: { status: 'failed', error: { code: 1027, message: 'blocked' } } })]);
    const outcome = await waitForVideo(v2, 'v2:abc', WS, 0, deps);
    expect(outcome.state).toBe('failed');
    expect(describeOutcome(outcome)).toMatch(/sensitive content/);
  });

  it('rejects odd task ids without calling MiniMax', async () => {
    const { deps, calls } = fakeDeps([]);
    await expect(waitForVideo(v1, 'v1:../../x', WS, 0, deps)).rejects.toThrow(/task id/);
    expect(calls).toHaveLength(0);
    expect(parseTaskHandle('777', 'MiniMax-H3')).toEqual({ api: 'v2', id: '777' });
  });

  it('requires an injected saver before a ready video can be kept', async () => {
    const { deps } = fakeDeps([
      json({ task: { status: 'succeeded', content: { url: 'https://cdn.example.com/v.mp4' } } }),
    ]);
    await expect(waitForVideo(v2, 'v2:abc', WS, 0, deps)).rejects.toThrow(/injected video saver/);
  });
});

describe('describeRecentTasks', () => {
  it('lists saved tasks by base name and never shows the full path', () => {
    const list: VideoTaskEntry[] = [
      {
        task: 'v1:1',
        model: 'MiniMax-Hailuo-2.3',
        providerId: 'mm',
        workspace: '/ws/a',
        at: Date.UTC(2026, 0, 1),
        file: '/ws/a/minimax-video-1.mp4',
      },
      {
        task: 'v2:2',
        model: 'MiniMax-H3',
        providerId: 'mm',
        workspace: '/ws/a',
        at: Date.UTC(2026, 0, 1, 1),
      },
    ];
    const text = describeRecentTasks(list);
    expect(text).toContain('saved as minimax-video-1.mp4');
    expect(text).not.toContain('/ws/a/');
    expect(text).toContain('not downloaded yet');
    expect(describeRecentTasks([])).toMatch(/No video tasks/);
  });
});

describe('Volcano Engine Ark (Seedance)', () => {
  const ark = { origin: 'https://ark.cn-beijing.volces.com', apiKey: FAKE_KEY, model: 'doubao-seedance-2-0-260128' };

  it('submits a Seedance task with frames and top-level parameters', async () => {
    const { deps, calls } = fakeDeps([json({ id: 'cgt-2026-abc' })]);
    deps.imageLoader = async () => 'data:image/png;base64,AQID';
    const task = await createVideoTask(ark, { prompt: 'a cat', first_frame_image: 'a.png', duration: 6 }, WS, deps);
    expect(task).toBe('ark:cgt-2026-abc');
    expect(calls[0].url).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toMatchObject({ model: ark.model, resolution: '720p', duration: 6, watermark: false });
    expect(body.ratio).toBeUndefined();
    expect(body.content[1]).toMatchObject({ type: 'image_url', role: 'first_frame' });
    expect(body.content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it('sends the account endpoint (ep-...) instead of the model name when one is set', async () => {
    const { deps, calls } = fakeDeps([json({ id: 'cgt-ep' })]);
    await createVideoTask({ ...ark, endpoint: 'ep-20261216123456-abcde' }, { prompt: 'x' }, WS, deps);
    expect(JSON.parse(String(calls[0].init?.body)).model).toBe('ep-20261216123456-abcde');
  });

  it('uses the BytePlus model name abroad and checks the length before paying', async () => {
    const { deps, calls } = fakeDeps([json({ id: 'cgt-1' })]);
    await createVideoTask({ ...ark, origin: 'https://ark.ap-southeast.bytepluses.com' }, { prompt: 'x' }, WS, deps);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toMatchObject({ model: 'dreamina-seedance-2-0-260128', ratio: '16:9', duration: 5 });
    await expect(createVideoTask(ark, { prompt: 'x', duration: 40 }, WS, fakeDeps([]).deps)).rejects.toThrow(
      /does not support/
    );
  });

  it('polls a task, saves the video, and explains a moderated one', async () => {
    const { deps } = fakeDeps([
      json({ id: 'cgt-1', status: 'running' }),
      json({ id: 'cgt-1', status: 'succeeded', content: { video_url: 'https://cdn.example/v.mp4' } }),
    ]);
    let savedPrefix = '';
    deps.videoSaver = async (url, dir, prefix) => {
      expect(url).toBe('https://cdn.example/v.mp4');
      savedPrefix = prefix;
      return `${dir}/${prefix}-1.mp4`;
    };
    const outcome = await waitForVideo(ark, 'ark:cgt-1', WS, 60_000, deps);
    expect(outcome.state).toBe('done');
    expect(savedPrefix).toBe('seedance-video');
    expect((outcome as { file: string }).file).toMatch(/seedance-video-/);

    const failed = await waitForVideo(
      ark,
      'ark:cgt-2',
      WS,
      0,
      fakeDeps([json({ status: 'failed', error: { code: 'OutputVideoSensitiveContentDetected', message: 'no' } })])
        .deps
    );
    expect(failed.state).toBe('failed');
    expect((failed as { message: string }).message).toMatch(/sensitive content/);
  });

  it('turns Ark HTTP errors into a hint', async () => {
    const { deps } = fakeDeps([
      json({ error: { code: 'InvalidEndpointOrModel.NotFound', message: 'not found', type: 'NotFound' } }, 404),
    ]);
    await expect(createVideoTask(ark, { prompt: 'x' }, WS, deps)).rejects.toThrow(/not activated/);
  });
});
