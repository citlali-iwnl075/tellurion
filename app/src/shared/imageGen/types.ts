// Shared types for image generation (MiniMax, Volcano Engine Ark Seedream, OpenAI).
// Types only: no runtime imports, safe for main, renderer and tests.

/**
 * Image vendor, matching the three Form A image APIs of the old version:
 * - `minimax`: `image-01` posts `/v1/image_generation`; `minimax-h3-image` posts `/v1/images/generations`
 *   (or `/v1/images/edits` when reference images are given).
 * - `ark`: Volcano Engine Ark (BytePlus ModelArk abroad) Seedream, `/images/generations`, size `2K`.
 * - `openai`: `/images/generations` (gpt-image and dall-e).
 */
export type ImageVendor = 'minimax' | 'ark' | 'openai';

export type ImageModelSpec = {
  /** Model id sent to the provider. */
  id: string;
  vendor: ImageVendor;
  /** Short name for menus when the id is long. */
  label?: string;
};

/**
 * Everything needed to call a provider (calling comes in a later phase).
 * `apiKey` comes from the main-process key store (never from `settings.json`, renderer state or logs).
 * `endpoint`: an Ark inference endpoint (ep-...) sent in place of the model name.
 */
export type ImageGenConfig = { origin: string; apiKey: string; model: string; endpoint?: string };

/** Non-secret image settings kept in `<userData>/image-gen/settings.json`. Keys live in the encrypted key store. */
export type ImageGenSettings = {
  enabled: boolean;
  /** Image vendor: MiniMax, Volcano Engine Ark or OpenAI. */
  vendor?: ImageVendor;
  model?: string;
  /** Ark inference endpoint (ep-...); kept only for Ark models. */
  endpoint?: string;
  /** https API origin of the provider (validated against the vendor). */
  origin?: string;
};
