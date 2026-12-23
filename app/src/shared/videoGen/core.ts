/**
 * Video generation client (MiniMax, Volcano Engine Ark Seedance).
 *
 * Video jobs are asynchronous and take minutes, while some agent
 * clients give a tool call only about a minute. So a call submits the
 * task, waits a bounded time, and otherwise hands back a task handle the agent
 * can check again later.
 *
 * Pure module (shared with the renderer): `fetch`, the clock and sleep are
 * injected, and the two file-system boundaries (reading a workspace image,
 * saving the downloaded video) are optional injected hooks. The old desktop
 * `imageInput` file reads, `downloadVideo` writes, task log files and the
 * fs-backed existence check are not part of this module.
 */

import {
  VIDEO_VENDOR_NAMES,
  videoApiOrigin,
  vendorOfApi,
  videoModelIdFor,
  videoModelSpec,
} from './config';
import type {
  VideoApi,
  VideoDeps,
  VideoGenConfig,
  VideoModelSpec,
  VideoOutcome,
  VideoRequest,
  VideoTaskEntry,
  VideoVendor,
} from './types';

export type {
  VideoApi,
  VideoDeps,
  VideoGenConfig,
  VideoModelSpec,
  VideoOutcome,
  VideoRequest,
  VideoTaskEntry,
  VideoVendor,
} from './types';

const REQUEST_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 10_000;
const RATIOS = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);

const ERROR_HINTS: Record<number, string> = {
  1002: 'MiniMax rate limit reached, try again in a minute.',
  1004: 'MiniMax rejected the API key. Check the MiniMax API key in the video generation settings.',
  1008: 'The MiniMax account balance is not enough for this video.',
  1026: 'MiniMax refused the prompt or input image as sensitive content. Rephrase it.',
  1027: 'MiniMax blocked the generated video as sensitive content. Rephrase the prompt.',
  1039: 'MiniMax token rate limit reached, try again later.',
  2013: 'MiniMax rejected the parameters (model, duration, resolution or image).',
  2049: 'The MiniMax API key is invalid. Check it in the video generation settings.',
};

/** Ark error codes are strings; the first matching prefix wins. */
const ARK_HINTS: Array<[RegExp, string]> = [
  [/^AuthenticationError/, 'Ark rejected the API key. Check the Ark API key in the video generation settings.'],
  [
    /^(AccountOverdueError|OperationDenied\.ServiceNotOpen)/,
    'The Ark account is overdue or video generation is not activated in the Ark console.',
  ],
  [
    /^(ModelNotOpen|InvalidEndpointOrModel\.NotFound)/,
    'This Seedance model is not activated for the Ark account. Activate it in the Ark console, or pick another model.',
  ],
  [
    /^InvalidEndpointOrModel\.ModelIDAccessDisabled/,
    'This Ark account must call the model through an endpoint (ep-...). Create one in the Ark console and enter its ID in the video generation settings.',
  ],
  [/^(SetLimitExceeded|QuotaExceeded)/, 'The Ark usage limit or free quota is used up, or too many tasks are queued.'],
  [/RateLimit|RequestBurstTooFast/, 'Ark rate limit reached, try again in a minute.'],
  [
    /^Input(Text|Image)SensitiveContentDetected/,
    'Ark refused the prompt or input image as sensitive content (real faces are not accepted as input). Rephrase or change the image.',
  ],
  [
    /^Output(Video|Image)SensitiveContentDetected/,
    'Ark blocked the generated video as sensitive content. Rephrase the prompt.',
  ],
  [/^InvalidParameter|^InvalidImageURL/, 'Ark rejected the parameters (model, duration, resolution, ratio or image).'],
];

export class VideoGenError extends Error {}

function describeApiError(
  code: number | string | undefined,
  httpStatus: number | undefined,
  vendor: VideoVendor = 'minimax'
): string {
  const hint =
    code === undefined
      ? undefined
      : typeof code === 'number'
        ? ERROR_HINTS[code]
        : ARK_HINTS.find(([pattern]) => pattern.test(code))?.[1];
  // Keep the vendor text short and on one line; it ends up in the chat.
  // Never echo provider text, arbitrary error codes or the API key.
  const detail = typeof code === 'number' && Number.isSafeInteger(code)
    ? `code ${code}` : httpStatus ? `HTTP ${httpStatus}` : '';
  if (hint && !detail) return hint;
  return hint ? `${hint} (${detail})` : `${VIDEO_VENDOR_NAMES[vendor]} request failed${detail ? ` (${detail})` : ''}.`;
}

const vendorOf = (cfg: VideoGenConfig): VideoVendor => {
  const spec = videoModelSpec(cfg.model);
  const api = videoApiOrigin(cfg.origin);
  if (!api || !spec || api.vendor !== vendorOfApi(spec.api) || api.origin !== cfg.origin || !cfg.apiKey?.trim()) {
    throw new VideoGenError('Invalid video provider configuration.');
  }
  return api.vendor;
};

function validHttps(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Turn an image argument into something the providers accept: an https URL or a data URI of a workspace file.
 * This module has no filesystem access, so local paths and `file://` URLs are handed to the injected loader.
 */
export async function imageInput(
  value: string,
  workspaceDir: string,
  imageLoader?: (value: string, workspaceDir: string) => Promise<string>
): Promise<string> {
  const trimmed = value.trim();
  if (validHttps(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^(file:\/\/|[a-z]:[\\/])/i.test(trimmed)) {
    throw new VideoGenError('Unsupported image location. Use an https URL or a file in the workspace.');
  }
  if (!imageLoader) {
    throw new VideoGenError('Reading a workspace image requires an injected image loader.');
  }
  return imageLoader(trimmed, workspaceDir);
}

function checkCombo(spec: VideoModelSpec, resolution: string, duration: number) {
  if (spec.combos[resolution]?.includes(duration)) return;
  const supported = Object.entries(spec.combos)
    .map(([res, durations]) => {
      const list =
        durations.length > 3 ? `${durations[0]}-${durations[durations.length - 1]}s` : `${durations.join('/')}s`;
      return `${res} ${list}`;
    })
    .join(', ');
  throw new VideoGenError(`${spec.id} does not support ${resolution} at ${duration}s. Supported: ${supported}.`);
}

async function call(deps: VideoDeps, cfg: VideoGenConfig, method: 'GET' | 'POST', route: string, body?: unknown) {
  const vendor = vendorOf(cfg);
  const name = VIDEO_VENDOR_NAMES[vendor];
  let res: Response;
  let text: string;
  try {
    res = await deps.fetch(`${cfg.origin}${vendor === 'ark' ? '/api/v3' : ''}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    throw new VideoGenError(`Could not reach ${name}.`);
  }
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    if (!res.ok) throw new VideoGenError(describeApiError(undefined, res.status, vendor));
    throw new VideoGenError(`${name} returned an unreadable response.`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new VideoGenError('Invalid video provider response.');
  if (vendor === 'ark') {
    if (res.ok) return json;
    const error = json.error as { code?: unknown; message?: string } | undefined;
    const code = typeof error?.code === 'string' && error.code ? error.code : undefined;
    throw new VideoGenError(describeApiError(code, res.status, 'ark'));
  }
  const baseResp = json.base_resp as { status_code?: number; status_msg?: string } | undefined;
  if (baseResp && typeof baseResp.status_code === 'number' && baseResp.status_code !== 0) {
    throw new VideoGenError(describeApiError(baseResp.status_code, res.status));
  }
  if (!res.ok) {
    const error = json.error as { message?: string } | undefined;
    const message = error?.message || `HTTP ${res.status}`;
    const code = /\((\d{3,5})\)\s*$/.exec(message)?.[1];
    throw new VideoGenError(describeApiError(code ? Number(code) : undefined, res.status));
  }
  return json;
}

/** Everything that can be refused before the user is asked to pay. Throws VideoGenError. */
export function checkVideoRequest(cfg: VideoGenConfig, req: VideoRequest) {
  const spec = videoModelSpec(cfg.model);
  if (!spec) throw new VideoGenError(`Unknown video model "${cfg.model}". Pick a model in the video generation settings.`);
  vendorOf(cfg);
  const prompt = req.prompt?.trim() || '';
  if (!prompt) throw new VideoGenError('The prompt is empty.');
  if (!req.first_frame_image && !spec.textToVideo) {
    throw new VideoGenError(`${spec.id} only animates an image. Pass first_frame_image, or switch the model.`);
  }
  if (req.first_frame_image && !spec.firstFrame) throw new VideoGenError(`${spec.id} does not take a first frame.`);
  if (req.last_frame_image && !spec.lastFrame) {
    throw new VideoGenError(`${spec.id} does not take a last frame. Use an H3 model for first-and-last-frame videos.`);
  }
  if (req.last_frame_image && !req.first_frame_image)
    throw new VideoGenError('last_frame_image needs first_frame_image.');
  const resolution = (req.resolution || spec.defaultResolution || '768P').toUpperCase();
  const duration = req.duration ?? spec.defaultDuration ?? 6;
  checkCombo(spec, resolution, duration);
  if (spec.api === 'v1' && prompt.length > 2000) throw new VideoGenError('The prompt must be 2000 characters or fewer for Hailuo models.');
  if (prompt.length > 7000) throw new VideoGenError('The prompt must be 7000 characters or fewer.');
  return { spec, prompt, resolution, duration };
}

export async function createVideoTask(
  cfg: VideoGenConfig,
  req: VideoRequest,
  workspaceDir: string,
  deps: VideoDeps
): Promise<string> {
  const { spec, prompt, resolution, duration } = checkVideoRequest(cfg, req);
  const first = req.first_frame_image
    ? await imageInput(req.first_frame_image, workspaceDir, deps.imageLoader)
    : undefined;
  const last = req.last_frame_image
    ? await imageInput(req.last_frame_image, workspaceDir, deps.imageLoader)
    : undefined;

  if (spec.api === 'ark') {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
    if (first) content.push({ type: 'image_url', role: 'first_frame', image_url: { url: first } });
    if (last) content.push({ type: 'image_url', role: 'last_frame', image_url: { url: last } });
    const json = await call(deps, cfg, 'POST', '/contents/generations/tasks', {
      model: cfg.endpoint || videoModelIdFor(spec, cfg.origin),
      content,
      resolution: resolution.toLowerCase(),
      duration,
      // With a frame the video follows the image's shape ("adaptive", the default).
      ...(first ? {} : { ratio: req.ratio && RATIOS.has(req.ratio) ? req.ratio : '16:9' }),
      ...(req.generate_audio === false ? { generate_audio: false } : {}),
      watermark: false,
    });
    if (typeof json.id !== 'string' || !json.id) throw new VideoGenError('Ark did not return a task id.');
    return `ark:${json.id}`;
  }

  if (spec.api === 'v1') {
    const json = await call(deps, cfg, 'POST', '/v1/video_generation', {
      model: spec.id,
      prompt,
      duration,
      resolution,
      ...(first ? { first_frame_image: first } : {}),
    });
    if (typeof json.task_id !== 'string' || !json.task_id) throw new VideoGenError('MiniMax did not return a task id.');
    return `v1:${json.task_id}`;
  }

  const ratio = req.ratio && RATIOS.has(req.ratio) ? req.ratio : '16:9';
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
  if (first) content.push({ type: 'image_url', role: 'first_frame', image_url: { url: first } });
  if (last) content.push({ type: 'image_url', role: 'last_frame', image_url: { url: last } });
  const json = await call(deps, cfg, 'POST', '/v2/video_generation', {
    model: spec.id,
    content,
    resolution,
    duration,
    // Image-to-video always follows the image's own shape.
    ...(first ? {} : { ratio }),
    ...(req.generate_audio === false ? { generate_audio: false } : {}),
  });
  const id = (json.task_id ?? (json.task as { id?: unknown } | undefined)?.id) as unknown;
  if (typeof id !== 'string' || !id) throw new VideoGenError('MiniMax did not return a task id.');
  return `v2:${id}`;
}

export function parseTaskHandle(handle: string, fallbackModel: string): { api: VideoApi; id: string } {
  const match = /^(v1|v2|ark):(.+)$/.exec(handle.trim());
  if (match) return { api: match[1] as VideoApi, id: match[2] };
  return { api: videoModelSpec(fallbackModel)?.api ?? 'v1', id: handle.trim() };
}

export type TaskState =
  | { state: 'pending'; status: string }
  | { state: 'failed'; message: string }
  | { state: 'ready'; url: string; width?: number; height?: number };

export async function queryVideoTask(cfg: VideoGenConfig, handle: string, deps: VideoDeps): Promise<TaskState> {
  const { api, id } = parseTaskHandle(handle, cfg.model);
  if (vendorOfApi(api) !== vendorOf(cfg)) throw new VideoGenError('Task and provider do not match.');
  if (!/^[\w-]{1,128}$/.test(id)) throw new VideoGenError('That does not look like a video task id.');
  if (api === 'ark') {
    const task = await call(deps, cfg, 'GET', `/contents/generations/tasks/${encodeURIComponent(id)}`);
    const status = String(task.status || 'unknown');
    if (status === 'failed' || status === 'cancelled' || status === 'expired') {
      const error = task.error as { code?: unknown; message?: string } | null | undefined;
      return {
        state: 'failed',
        message:
          status === 'failed'
            ? describeApiError(typeof error?.code === 'string' ? error.code : undefined, undefined, 'ark')
            : `The Ark task was ${status}.`,
      };
    }
    if (status !== 'succeeded') return { state: 'pending', status };
    const url = (task.content as { video_url?: unknown } | undefined)?.video_url;
    if (!validHttps(url)) throw new VideoGenError('Ark did not return a download link.');
    return { state: 'ready', url };
  }
  if (api === 'v1') {
    const json = await call(deps, cfg, 'GET', `/v1/query/video_generation?task_id=${encodeURIComponent(id)}`);
    const status = String(json.status || 'Unknown');
    if (status === 'Fail') return { state: 'failed', message: 'MiniMax could not generate this video.' };
    if (status !== 'Success') return { state: 'pending', status };
    const fileId = json.file_id;
    if ((typeof fileId !== 'string' && typeof fileId !== 'number') || fileId === '') {
      throw new VideoGenError('MiniMax finished the task but did not return a file.');
    }
    const file = await call(deps, cfg, 'GET', `/v1/files/retrieve?file_id=${encodeURIComponent(String(fileId))}`);
    const url = (file.file as { download_url?: unknown } | undefined)?.download_url;
    if (!validHttps(url)) throw new VideoGenError('MiniMax did not return a download link.');
    return {
      state: 'ready',
      url,
      width: typeof json.video_width === 'number' ? json.video_width : undefined,
      height: typeof json.video_height === 'number' ? json.video_height : undefined,
    };
  }
  const json = await call(deps, cfg, 'GET', `/v2/query/video_generation/${encodeURIComponent(id)}`);
  const task = ((json.task as Record<string, unknown> | undefined) ?? json) as Record<string, unknown>;
  const status = String(task.status || 'unknown');
  if (status === 'failed' || status === 'cancelled') {
    const error = task.error as { code?: unknown; message?: string } | undefined;
    return {
      state: 'failed',
      message:
        status === 'cancelled'
          ? 'The MiniMax task was cancelled.'
          : describeApiError(Number(error?.code) || undefined, undefined),
    };
  }
  if (status !== 'succeeded') return { state: 'pending', status };
  const url = (task.content as { url?: unknown } | undefined)?.url;
  if (!validHttps(url)) throw new VideoGenError('MiniMax did not return a download link.');
  return { state: 'ready', url };
}

/** The caller owns one saved-result cache per provider account. Never put a key in the cache. */
export async function waitForVideo(
  cfg: VideoGenConfig,
  task: string,
  workspaceDir: string,
  waitMs: number,
  deps: VideoDeps,
  saved: Map<string, string> = new Map()
): Promise<VideoOutcome> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new VideoGenError('Invalid wait time.');
  const vendor = vendorOf(cfg);
  const cacheKey = JSON.stringify([workspaceDir, cfg.origin, cfg.model, task]);
  const known = saved.get(cacheKey);
  if (known) return { state: 'done', task, file: known };
  const deadline = deps.now() + waitMs;
  for (;;) {
    // Polling is sequential by nature.
    const state = await queryVideoTask(cfg, task, deps);
    if (state.state === 'failed') return { state: 'failed', task, message: state.message };
    if (state.state === 'ready') {
      if (!deps.videoSaver) throw new VideoGenError('Saving the video requires an injected video saver.');
      const file = await deps.videoSaver(
        state.url,
        workspaceDir,
        vendor === 'ark' ? 'seedance-video' : 'minimax-video'
      );
      saved.set(cacheKey, file);
      return { state: 'done', task, file, width: state.width, height: state.height };
    }
    if (deps.now() + POLL_INTERVAL_MS > deadline) return { state: 'pending', task, status: state.status };
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

// The tool names below are kept from the old build until the MCP layer settles its final names.
export function describeOutcome(outcome: VideoOutcome): string {
  if (outcome.state === 'done') {
    const size = outcome.width && outcome.height ? ` (${outcome.width}x${outcome.height})` : '';
    return [
      `Video ready${size}: ${outcome.file}`,
      'Tell the user the absolute path above exactly as written so the app can show a playable preview. Do not download it again.',
    ].join('\n');
  }
  if (outcome.state === 'pending') {
    return [
      `The video is still being generated (status: ${outcome.status}). Task id: ${outcome.task}`,
      'Generation usually takes a few minutes. Call aionui_video_status with this task id to wait for it again. Do not submit the same video twice; each submission is billed.',
    ].join('\n');
  }
  return `Video generation failed: ${outcome.message} Task id: ${outcome.task}`;
}

const baseName = (file: string): string => file.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || file;

export function describeRecentTasks(list: VideoTaskEntry[]): string {
  if (!list.length) return 'No video tasks from this workspace in the last 24 hours.';
  return [
    'Video tasks from this workspace (oldest first). Call aionui_video_status with a task id to wait for or download one; do not submit them again.',
    ...list.map(
      (e) =>
        `- ${e.task} | ${new Date(e.at).toISOString()} | ${e.model} | ${e.file ? `saved as ${baseName(e.file)}` : 'not downloaded yet'}`
    ),
  ].join('\n');
}
