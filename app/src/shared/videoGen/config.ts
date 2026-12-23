// Video generation provider/model catalogue and non-secret settings validation.
// Pure: no Electron, no fs, no network. Ported from the old desktop
// `src/common/config/videoGeneration.ts` (provider-store and MCP parts dropped;
// keys now live in the main-process encrypted key store).
import type { VideoApi, VideoGenConfig, VideoGenSettings, VideoModelSpec, VideoVendor } from './types';

export const vendorOfApi = (api: VideoApi): VideoVendor => (api === 'ark' ? 'ark' : 'minimax');

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const HAILUO = { '768P': [6, 10], '1080P': [6] };

export const VIDEO_MODELS: readonly VideoModelSpec[] = [
  { id: 'MiniMax-Hailuo-2.3', api: 'v1', combos: HAILUO, textToVideo: true, firstFrame: true, lastFrame: false },
  {
    id: 'MiniMax-Hailuo-2.3-Fast',
    api: 'v1',
    combos: HAILUO,
    textToVideo: false,
    firstFrame: true,
    lastFrame: false,
  },
  { id: 'MiniMax-Hailuo-02', api: 'v1', combos: HAILUO, textToVideo: true, firstFrame: true, lastFrame: false },
  {
    id: 'MiniMax-H3',
    api: 'v2',
    combos: { '480P': range(4, 15), '768P': range(4, 15), '2K': range(4, 15) },
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  },
  {
    id: 'MiniMax-H3-Highspeed',
    api: 'v2',
    combos: { '480P': range(4, 15), '768P': range(4, 15) },
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  },
  {
    id: 'MiniMax-H3-Lite',
    api: 'v2',
    combos: { '480P': range(4, 15), '768P': range(4, 15) },
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  },
  {
    id: 'MiniMax-H3-Max',
    api: 'v2',
    combos: { '480P': range(5, 15), '768P': range(5, 15) },
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  },
  {
    id: 'MiniMax-H3-Max-Turbo',
    api: 'v2',
    combos: { '480P': range(5, 15), '768P': range(5, 15) },
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  },
  ...arkSeedance(),
];

/** Seedance on Ark: every 2.x model does text, first frame and first-and-last frame, at 24 fps. */
function arkSeedance(): VideoModelSpec[] {
  const big = { '480P': range(4, 15), '720P': range(4, 15), '1080P': range(4, 15), '4K': range(4, 15) };
  const small = { '480P': range(4, 15), '720P': range(4, 15) };
  const long = { '480P': range(4, 30), '720P': range(4, 30), '1080P': range(4, 30), '4K': range(4, 30) };
  const longSmall = { '480P': range(4, 30), '720P': range(4, 30) };
  const model = (version: string, label: string, combos: Record<string, number[]>): VideoModelSpec => ({
    id: `doubao-seedance-${version}`,
    intlId: `dreamina-seedance-${version}`,
    label,
    api: 'ark',
    defaultResolution: '720P',
    defaultDuration: 5,
    combos,
    textToVideo: true,
    firstFrame: true,
    lastFrame: true,
  });
  return [
    model('2-0-260128', 'Seedance 2.0', big),
    model('2-0-fast-260128', 'Seedance 2.0 Fast', small),
    model('2-0-mini-260615', 'Seedance 2.0 Mini', small),
    model('2-5-260628', 'Seedance 2.5', long),
    model('2-5-flash-261115', 'Seedance 2.5 Flash', longSmall),
  ];
}

export const DEFAULT_VIDEO_MODEL = 'MiniMax-Hailuo-2.3';
export const DEFAULT_ARK_VIDEO_MODEL = 'doubao-seedance-2-0-260128';

export const defaultVideoModel = (vendor: VideoVendor): string =>
  vendor === 'ark' ? DEFAULT_ARK_VIDEO_MODEL : DEFAULT_VIDEO_MODEL;

export function videoModelSpec(id?: string | null): VideoModelSpec | undefined {
  return VIDEO_MODELS.find((model) => model.id === id || (!!id && model.intlId === id));
}

export const videoModelsOf = (vendor: VideoVendor): VideoModelSpec[] =>
  VIDEO_MODELS.filter((model) => vendorOfApi(model.api) === vendor);

/** The id to send: Ark abroad (BytePlus) names the same model differently. */
export function videoModelIdFor(spec: VideoModelSpec, origin: string): string {
  return spec.intlId && isBytePlusOrigin(origin) ? spec.intlId : spec.id;
}

/** https origin of a MiniMax API host, e.g. `https://api.minimaxi.com/v1` -> `https://api.minimaxi.com`. */
export function miniMaxApiOrigin(baseUrl?: string | null): string | null {
  try {
    const url = new URL((baseUrl || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    return /(^|\.)minimaxi?\.(com|io|cn|chat)$/.test(host) ? url.origin : null;
  } catch {
    return null;
  }
}

export function isMiniMaxProvider(provider: { base_url?: string | null }): boolean {
  return miniMaxApiOrigin(provider.base_url) !== null;
}

/** https origin of a Volcano Engine Ark or BytePlus ModelArk host, e.g. `https://ark.cn-beijing.volces.com`. */
export function arkApiOrigin(baseUrl?: string | null): string | null {
  try {
    const url = new URL((baseUrl || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return /^ark\.[a-z0-9-]+\.(volces|bytepluses)\.com$/.test(url.hostname.toLowerCase()) ? url.origin : null;
  } catch {
    return null;
  }
}

const isBytePlusOrigin = (origin: string) => /\.bytepluses\.com$/i.test(new URL(origin).hostname);

/** Which video vendor a base URL points at, if any. */
export function videoApiOrigin(baseUrl?: string | null): { origin: string; vendor: VideoVendor } | null {
  const minimax = miniMaxApiOrigin(baseUrl);
  if (minimax) return { origin: minimax, vendor: 'minimax' };
  const ark = arkApiOrigin(baseUrl);
  return ark ? { origin: ark, vendor: 'ark' } : null;
}

export function isVideoProvider(provider: { base_url?: string | null }): boolean {
  return videoApiOrigin(provider.base_url) !== null;
}

export const VIDEO_VENDOR_NAMES: Readonly<Record<VideoVendor, string>> = {
  minimax: 'MiniMax',
  ark: 'Volcano Engine Ark',
};

/**
 * An Ark inference endpoint id. Some Ark accounts can only call a model through an endpoint they created
 * in the console (the API then answers ModelIDAccessDisabled for the plain model name).
 */
export const isArkEndpointId = (value: unknown): value is string =>
  typeof value === 'string' && /^ep-[a-z0-9][a-z0-9_-]{3,79}$/i.test(value);

/** The endpoint to keep for this model: only a valid id, and only on Ark. */
export const arkEndpointFor = (model: string | undefined, endpoint: unknown): string | undefined =>
  videoModelSpec(model)?.api === 'ark' && isArkEndpointId(endpoint) ? endpoint : undefined;

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export const DEFAULT_VIDEO_SETTINGS: VideoGenSettings = { enabled: false };

/**
 * Validate non-secret video settings (`<userData>/video-gen/settings.json`):
 * `vendor`, `model` and `origin` must agree with one model in the catalogue, `endpoint`
 * is kept only for Ark models, and `enabled` stays true only when the result is usable.
 * Anything malformed counts as "off"; never carries a key.
 */
export function normalizeVideoGenSettings(value: unknown): VideoGenSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_VIDEO_SETTINGS };
  const raw = value as Record<string, unknown>;
  const spec = videoModelSpec(str(raw.model));
  const api = videoApiOrigin(str(raw.origin));
  const wanted: VideoVendor | undefined = raw.vendor === 'minimax' || raw.vendor === 'ark' ? raw.vendor : undefined;
  const modelVendor = spec ? vendorOfApi(spec.api) : undefined;
  const vendor = wanted ?? modelVendor;
  const out: VideoGenSettings = { enabled: false };
  if (vendor) out.vendor = vendor;
  // A model that belongs to the other vendor makes the whole selection invalid.
  if (spec && (!wanted || wanted === modelVendor)) out.model = spec.id;
  else if (spec) return out;
  const origin = spec && api && modelVendor && api.vendor === modelVendor ? api.origin : undefined;
  if (origin) out.origin = origin;
  const endpoint = arkEndpointFor(out.model, raw.endpoint);
  if (endpoint) out.endpoint = endpoint;
  out.enabled = raw.enabled === true && !!spec && !!origin;
  return out;
}

/** Parse a settings JSON text; anything malformed counts as "off". */
export function parseVideoGenSettings(text: string | undefined): VideoGenSettings {
  try {
    return normalizeVideoGenSettings(JSON.parse(text || ''));
  } catch {
    return { ...DEFAULT_VIDEO_SETTINGS };
  }
}

/**
 * Combine validated settings with a key from the main-process key store.
 * Returns null when the settings are off/inconsistent or there is no key.
 */
export function videoGenConfigFrom(settings: VideoGenSettings, apiKey?: string | null): VideoGenConfig | null {
  if (!settings.enabled) return null;
  const spec = videoModelSpec(settings.model);
  if (!spec || !settings.vendor || !settings.origin) return null;
  if (vendorOfApi(spec.api) !== settings.vendor) return null;
  if (videoApiOrigin(settings.origin)?.vendor !== settings.vendor) return null;
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return null;
  return {
    origin: settings.origin,
    apiKey: key,
    model: spec.id,
    endpoint: arkEndpointFor(spec.id, settings.endpoint),
  };
}
