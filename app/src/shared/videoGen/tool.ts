// S416 (#57): the video tools a partner gets while video generation is on. Main asks the user
// before anything is billed, then generates and downloads on its own.
import { record } from '../appTools/tool';
import type { VideoRequest } from './types';

export const VIDEO_SERVER = 'tellurion_video';
export const VIDEO_OUTPUT_DIR = 'generated-videos';
/** The approval card has to show the whole prompt. */
export const VIDEO_PROMPT_MAX = 1000;
export const VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const;
/** One call never waits longer than this: CLIs give up on a tool after about a minute. */
export const VIDEO_WAIT_MS = 40_000;

const frame = (which: string) => ({ type: 'string', minLength: 1, maxLength: 512,
  description: `Image in the task folder to use as the ${which} frame (PNG, JPEG or WebP).` });

export const VIDEO_TOOLS = [
  {
    name: 'make_video',
    description: 'Generate one short video with the provider the user set up in Tellurion. Only call this when the user asked ' +
      'for a video: it is billed to their account, and they confirm each one in the app first. Returns an id and a state. ' +
      'While the state is waiting_for_approval or generating, call video_status with the id. Do not end your turn while it is ' +
      'waiting_for_approval, that withdraws the question. Never submit the same video twice.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: VIDEO_PROMPT_MAX },
        duration: { type: 'integer', minimum: 1, maximum: 60, description: 'Seconds. Leave out for the model default.' },
        resolution: { type: 'string', maxLength: 16, description: 'For example 768P or 1080P. Leave out for the model default.' },
        ratio: { type: 'string', enum: VIDEO_RATIOS, description: 'Shape of a video without a first frame.' },
        generate_audio: { type: 'boolean' },
        first_frame_image: frame('first'),
        last_frame_image: frame('last'),
      },
    },
  },
  {
    name: 'video_status',
    description: 'Wait a little for one video and return its state. When it is done, file is the path inside the task folder. ' +
      'Without id, lists the recent videos of this folder. Generation continues after your turn ends, and the user is notified.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: [],
      properties: { id: { type: 'string', pattern: '^[0-9a-f-]{36}$' } },
    },
  },
] as const;

export type VideoAction = { name: 'make_video'; request: VideoRequest } | { name: 'video_status'; id?: string };

// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const line = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max && !HIDDEN.test(v) && !/[\n\t]/.test(v);

export function parseVideoAction(name: unknown, args: unknown): VideoAction | null {
  const tool = VIDEO_TOOLS.find(t => t.name === name);
  if (!tool || !record(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k))) return null;
  if (tool.name === 'video_status') {
    const { id } = args;
    if (id === undefined) return { name: 'video_status' };
    return typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) ? { name: 'video_status', id } : null;
  }
  const { prompt, duration, resolution, ratio, generate_audio, first_frame_image, last_frame_image } = args;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > VIDEO_PROMPT_MAX || HIDDEN.test(prompt)) return null;
  if (duration !== undefined && !(Number.isInteger(duration) && (duration as number) >= 1 && (duration as number) <= 60)) return null;
  if (resolution !== undefined && !(line(resolution, 16) && /^[0-9a-z]+$/i.test(resolution))) return null;
  if (ratio !== undefined && !(VIDEO_RATIOS as readonly unknown[]).includes(ratio)) return null;
  if (generate_audio !== undefined && typeof generate_audio !== 'boolean') return null;
  if ([first_frame_image, last_frame_image].some(f => f !== undefined && !line(f, 512))) return null;
  return { name: 'make_video', request: {
    prompt: prompt.trim(),
    ...(duration !== undefined ? { duration: duration as number } : {}),
    ...(resolution !== undefined ? { resolution: resolution as string } : {}),
    ...(ratio !== undefined ? { ratio: ratio as string } : {}),
    ...(generate_audio !== undefined ? { generate_audio } : {}),
    ...(first_frame_image !== undefined ? { first_frame_image: first_frame_image as string } : {}),
    ...(last_frame_image !== undefined ? { last_frame_image: last_frame_image as string } : {}),
  } };
}

/** What a partner, the settings page and the file on disk call a video's progress. */
export type VideoJobState = 'waiting_for_approval' | 'generating' | 'done' | 'failed' | 'declined' | 'withdrawn';

/** Shown in settings. No key, address or full path. */
export interface VideoJobView {
  id: string;
  state: VideoJobState;
  model: string;
  prompt: string;
  at: number;
  file?: string;
  message?: string;
  /** It may have been billed: look at the provider's console before ordering again. */
  check?: true;
}
