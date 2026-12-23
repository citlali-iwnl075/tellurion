// Image generation provider/model catalogue and non-secret settings validation.
// Pure: no Electron, no fs, no network. Written fresh for tellurion (plan C):
// the old version's own Form A logic (`common/chat/imagesApi.ts`) was only used
// as a reference for the vendor hosts, model names and request shapes below.
import type { ImageGenConfig, ImageGenSettings, ImageModelSpec, ImageVendor } from './types';

export const IMAGE_VENDORS: readonly ImageVendor[] = ['minimax', 'ark', 'openai'];

export const isImageVendor = (value: unknown): value is ImageVendor =>
  value === 'minimax' || value === 'ark' || value === 'openai';

export const IMAGE_MODELS: readonly ImageModelSpec[] = [
  { id: 'doubao-seedream-5-5-261028', vendor: 'ark', label: 'Seedream 5.5' },
  { id: 'image-01', vendor: 'minimax', label: 'MiniMax Image-01' },
  { id: 'minimax-h3-image', vendor: 'minimax', label: 'MiniMax H3 Image' },
  { id: 'gpt-image-1', vendor: 'openai', label: 'GPT Image 1' },
  { id: 'dall-e-3', vendor: 'openai', label: 'DALL-E 3' },
];

export const DEFAULT_IMAGE_MODEL = 'image-01';
export const DEFAULT_ARK_IMAGE_MODEL = 'doubao-seedream-5-5-261028';
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-1';

export const defaultImageModel = (vendor: ImageVendor): string => {
  if (vendor === 'ark') return DEFAULT_ARK_IMAGE_MODEL;
  if (vendor === 'openai') return DEFAULT_OPENAI_IMAGE_MODEL;
  return DEFAULT_IMAGE_MODEL;
};

export function imageModelSpec(id?: string | null): ImageModelSpec | undefined {
  return IMAGE_MODELS.find((model) => model.id === id);
}

export const imageModelsOf = (vendor: ImageVendor): ImageModelSpec[] =>
  IMAGE_MODELS.filter((model) => model.vendor === vendor);

/** https origin of a MiniMax API host, e.g. `https://api.minimaxi.com/v1` -> `https://api.minimaxi.com`. */
export function miniMaxImageOrigin(baseUrl?: string | null): string | null {
  try {
    const url = new URL((baseUrl || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    return /(^|\.)minimaxi?\.(com|io|cn|chat)$/.test(host) ? url.origin : null;
  } catch {
    return null;
  }
}

/** https origin of a Volcano Engine Ark or BytePlus ModelArk host, e.g. `https://ark.cn-beijing.volces.com`. */
export function arkImageOrigin(baseUrl?: string | null): string | null {
  try {
    const url = new URL((baseUrl || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return /^ark\.[a-z0-9-]+\.(volces|bytepluses)\.com$/.test(url.hostname.toLowerCase()) ? url.origin : null;
  } catch {
    return null;
  }
}

/** https origin of the OpenAI API. */
export function openAiImageOrigin(baseUrl?: string | null): string | null {
  try {
    const url = new URL((baseUrl || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.hostname.toLowerCase() === 'api.openai.com' ? url.origin : null;
  } catch {
    return null;
  }
}

/** Which image vendor a base URL points at, if any. */
export function imageApiOrigin(baseUrl?: string | null): { origin: string; vendor: ImageVendor } | null {
  const minimax = miniMaxImageOrigin(baseUrl);
  if (minimax) return { origin: minimax, vendor: 'minimax' };
  const ark = arkImageOrigin(baseUrl);
  if (ark) return { origin: ark, vendor: 'ark' };
  const openai = openAiImageOrigin(baseUrl);
  return openai ? { origin: openai, vendor: 'openai' } : null;
}

/** The origins offered in the settings screen (any host matching the vendor rules is also accepted). */
export const IMAGE_VENDOR_ORIGINS: Readonly<Record<ImageVendor, readonly string[]>> = {
  minimax: ['https://api.minimaxi.com', 'https://api.minimax.io'],
  ark: ['https://ark.cn-beijing.volces.com'],
  openai: ['https://api.openai.com'],
};

export const IMAGE_VENDOR_NAMES: Readonly<Record<ImageVendor, string>> = {
  minimax: 'MiniMax',
  ark: 'Volcano Engine Ark',
  openai: 'OpenAI',
};

/**
 * An Ark inference endpoint id (same shape video generation accepts). Some Ark accounts
 * can only call a model through an endpoint they created in the console.
 */
export const isImageArkEndpointId = (value: unknown): value is string =>
  typeof value === 'string' && /^ep-[a-z0-9][a-z0-9_-]{3,79}$/i.test(value);

/** The endpoint to keep for this model: only a valid id, and only on Ark. */
export const imageArkEndpointFor = (model: string | undefined, endpoint: unknown): string | undefined =>
  imageModelSpec(model)?.vendor === 'ark' && isImageArkEndpointId(endpoint) ? endpoint : undefined;

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export const DEFAULT_IMAGE_SETTINGS: ImageGenSettings = { enabled: false };

/**
 * Validate non-secret image settings (`<userData>/image-gen/settings.json`):
 * `vendor`, `model` and `origin` must agree with one model in the catalogue, `endpoint`
 * is kept only for Ark models, and `enabled` stays true only when the result is usable.
 * Anything malformed counts as "off"; never carries a key.
 */
export function normalizeImageGenSettings(value: unknown): ImageGenSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_IMAGE_SETTINGS };
  const raw = value as Record<string, unknown>;
  const spec = imageModelSpec(str(raw.model));
  const api = imageApiOrigin(str(raw.origin));
  const wanted: ImageVendor | undefined = isImageVendor(raw.vendor) ? raw.vendor : undefined;
  const modelVendor = spec?.vendor;
  const vendor = wanted ?? modelVendor;
  const out: ImageGenSettings = { enabled: false };
  if (vendor) out.vendor = vendor;
  // A model that belongs to the other vendor makes the whole selection invalid.
  if (spec && (!wanted || wanted === modelVendor)) out.model = spec.id;
  else if (spec) return out;
  const origin = spec && api && modelVendor && api.vendor === modelVendor ? api.origin : undefined;
  if (origin) out.origin = origin;
  const endpoint = imageArkEndpointFor(out.model, raw.endpoint);
  if (endpoint) out.endpoint = endpoint;
  out.enabled = raw.enabled === true && !!spec && !!origin;
  return out;
}

/** Parse a settings JSON text; anything malformed counts as "off". */
export function parseImageGenSettings(text: string | undefined): ImageGenSettings {
  try {
    return normalizeImageGenSettings(JSON.parse(text || ''));
  } catch {
    return { ...DEFAULT_IMAGE_SETTINGS };
  }
}

/**
 * Combine validated settings with a key from the main-process key store.
 * Returns null when the settings are off/inconsistent or there is no key.
 */
export function imageGenConfigFrom(settings: ImageGenSettings, apiKey?: string | null): ImageGenConfig | null {
  if (!settings.enabled) return null;
  const spec = imageModelSpec(settings.model);
  if (!spec || !settings.vendor || !settings.origin) return null;
  if (spec.vendor !== settings.vendor) return null;
  if (imageApiOrigin(settings.origin)?.vendor !== settings.vendor) return null;
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return null;
  return {
    origin: settings.origin,
    apiKey: key,
    model: spec.id,
    endpoint: imageArkEndpointFor(spec.id, settings.endpoint),
  };
}
