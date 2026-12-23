// 第 8 批 · 视频生成 (settings). The main process keeps the non-secret settings and the API keys
// (encrypted with safeStorage, S43/S46). Keys only go in: the page gets back a masked form.

import type { Result } from '@/lib/service';
import { host } from '@/lib/host';
import type { VideoJobView } from '../../../shared/videoGen/tool';
import type { VideoGenSettings, VideoVendor } from '../../../shared/videoGen/types';

export type { VideoGenSettings, VideoJobView, VideoVendor };

export interface VideoKeyState {
  set: boolean;
  masked?: string;
}

export interface VideoGenStatus {
  settings: VideoGenSettings;
  keys: Record<VideoVendor, VideoKeyState>;
  encryption: 'available' | 'unavailable';
}

export type VideoGenPatch = Partial<{ enabled: boolean; vendor: VideoVendor; origin: string; model: string; endpoint: string | null }>;

export interface VideoGenBridge {
  status(): Promise<Result<VideoGenStatus>>;
  patch(patch: VideoGenPatch): Promise<Result<VideoGenSettings>>;
  setKey(vendor: VideoVendor, key: string): Promise<Result<{ masked: string }>>;
  removeKey(vendor: VideoVendor): Promise<Result<unknown>>;
  /** S416: videos partners asked for, newest first. */
  jobs?(): Promise<Result<VideoJobView[]>>;
  showJob?(id: string): Promise<Result<unknown>>;
}

let override: VideoGenBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setVideoGenBridge(b: VideoGenBridge | null) {
  override = b;
}
export function videoGenBridge(): VideoGenBridge | null {
  return override ?? (host() as { videoGen?: VideoGenBridge } | undefined)?.videoGen ?? null;
}

/** Where each vendor's API can be reached. The first one is the default. */
export const VIDEO_REGIONS: Record<VideoVendor, { origin: string; region: 'cn' | 'intl' }[]> = {
  minimax: [
    { origin: 'https://api.minimaxi.com', region: 'cn' },
    { origin: 'https://api.minimax.io', region: 'intl' },
  ],
  ark: [
    { origin: 'https://ark.cn-beijing.volces.com', region: 'cn' },
    { origin: 'https://ark.ap-southeast.bytepluses.com', region: 'intl' },
  ],
};

const mask = (key: string) => '••••' + key.slice(-4);

/** A pretend store for the browser preview: nothing saved yet, encryption works. */
export function createDemoVideoGen(): VideoGenBridge {
  let settings: VideoGenSettings = { enabled: false };
  const keys: Record<VideoVendor, VideoKeyState> = { minimax: { set: false }, ark: { set: false } };
  return {
    status: async () => ({ ok: true, data: { settings: { ...settings }, keys: { minimax: { ...keys.minimax }, ark: { ...keys.ark } }, encryption: 'available' } }),
    patch: async (p) => {
      const next = { ...settings, ...p } as VideoGenSettings & { endpoint?: string | null };
      if (next.endpoint === null) delete next.endpoint;
      if (p.enabled && !(next.model && next.origin)) return { ok: false, code: 'INVALID' };
      settings = next as VideoGenSettings;
      return { ok: true, data: settings };
    },
    setKey: async (vendor, key) => {
      await new Promise((r) => setTimeout(r, 300));
      keys[vendor] = { set: true, masked: mask(key.trim()) };
      return { ok: true, data: { masked: mask(key.trim()) } };
    },
    removeKey: async (vendor) => {
      keys[vendor] = { set: false };
      return { ok: true, data: null };
    },
  };
}
