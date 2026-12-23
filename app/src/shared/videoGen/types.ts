// Shared types for video generation (MiniMax and Volcano Engine Ark Seedance).
// Types only: no runtime imports, safe for main, renderer and tests.

/**
 * MiniMax runs two task APIs: v1 for Hailuo models, v2 for the H3 family.
 * `ark` is Volcano Engine Ark (BytePlus ModelArk abroad) running Seedance.
 */
export type VideoApi = 'v1' | 'v2' | 'ark';

export type VideoVendor = 'minimax' | 'ark';

export type VideoModelSpec = {
  /** Model id on the China endpoint (and the only id for MiniMax). */
  id: string;
  /** Model id on BytePlus ModelArk, where the same model has another name. */
  intlId?: string;
  /** Short name for menus when the id is long. */
  label?: string;
  api: VideoApi;
  /** Used when the caller does not ask for one. */
  defaultResolution?: string;
  defaultDuration?: number;
  /** Supported duration (seconds) for each resolution. */
  combos: Record<string, number[]>;
  textToVideo: boolean;
  firstFrame: boolean;
  lastFrame: boolean;
};

/**
 * Everything needed to call a provider. `apiKey` comes from the main-process key store
 * (never from `settings.json`, renderer state or logs).
 * `endpoint`: an Ark inference endpoint (ep-...) sent in place of the model name.
 */
export type VideoGenConfig = { origin: string; apiKey: string; model: string; endpoint?: string };

export type VideoRequest = {
  prompt: string;
  first_frame_image?: string;
  last_frame_image?: string;
  duration?: number;
  resolution?: string;
  ratio?: string;
  generate_audio?: boolean;
};

export type VideoDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Injected workspace image reader returning an https URL or data URI; no fs access here. */
  imageLoader?: (value: string, workspaceDir: string) => Promise<string>;
  /** Injected video saver receiving (url, workspaceDir, prefix) and returning the saved path. */
  videoSaver?: (url: string, workspaceDir: string, prefix: string) => Promise<string>;
};

export type VideoOutcome =
  | { state: 'done'; task: string; file: string; width?: number; height?: number }
  | { state: 'pending'; task: string; status: string }
  | { state: 'failed'; task: string; message: string };

export type VideoTaskEntry = {
  task: string;
  model: string;
  /** Provider (account) the task was billed to. */
  providerId: string;
  /** Workspace of the session that submitted it; tasks are only visible there. */
  workspace: string;
  at: number;
  file?: string;
};

/** Non-secret video settings kept in `<userData>/video-gen/settings.json`. Keys live in the encrypted key store. */
export type VideoGenSettings = {
  enabled: boolean;
  /** Video vendor: MiniMax or Volcano Engine Ark. */
  vendor?: VideoVendor;
  model?: string;
  /** Ark inference endpoint (ep-...); kept only for Ark models. */
  endpoint?: string;
  /** https API origin of the provider (validated against the vendor). */
  origin?: string;
};
