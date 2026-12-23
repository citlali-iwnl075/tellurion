// S193 · 图片生成 (settings). The main process keeps the non-secret settings and the API keys
// (encrypted with safeStorage, S190). Keys only go in: the page gets back a masked form.

import type { Result } from '@/lib/service';
import { host } from '@/lib/host';
import type { ImageGenSettings, ImageVendor } from '../../../shared/imageGen/types';

export type { ImageGenSettings, ImageVendor };

export interface ImageKeyState {
  set: boolean;
  masked?: string;
}

export interface ImageGenStatus {
  settings: ImageGenSettings;
  keys: Record<ImageVendor, ImageKeyState>;
  encryption: 'available' | 'unavailable';
}

export type ImageGenPatch = Partial<{ enabled: boolean; vendor: ImageVendor; origin: string; model: string; endpoint: string | null }>;

export interface ImageGenBridge {
  status(): Promise<Result<ImageGenStatus>>;
  patch(patch: ImageGenPatch): Promise<Result<ImageGenSettings>>;
  setKey(vendor: ImageVendor, key: string): Promise<Result<{ masked: string }>>;
  removeKey(vendor: ImageVendor): Promise<Result<unknown>>;
}

let override: ImageGenBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setImageGenBridge(b: ImageGenBridge | null) {
  override = b;
}
export function imageGenBridge(): ImageGenBridge | null {
  return override ?? (host() as { imageGen?: ImageGenBridge } | undefined)?.imageGen ?? null;
}

const mask = (key: string) => '••••' + key.slice(-4);

/** A pretend store for the browser preview: nothing saved yet, encryption works. */
export function createDemoImageGen(): ImageGenBridge {
  let settings: ImageGenSettings = { enabled: false };
  const keys: Record<ImageVendor, ImageKeyState> = {
    minimax: { set: false },
    ark: { set: false },
    openai: { set: false },
  };
  return {
    status: async () => ({
      ok: true,
      data: {
        settings: { ...settings },
        keys: { minimax: { ...keys.minimax }, ark: { ...keys.ark }, openai: { ...keys.openai } },
        encryption: 'available',
      },
    }),
    patch: async (p) => {
      const next = { ...settings, ...p } as ImageGenSettings & { endpoint?: string | null };
      if (next.endpoint === null) delete next.endpoint;
      if (p.enabled && !(next.model && next.origin)) return { ok: false, code: 'INVALID' };
      settings = next as ImageGenSettings;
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
