// S195 (#56): constants and input validation for the partner image generation tool
// (`generate_image` on the `tellurion_image_gen` MCP server). Shared by the main-process
// broker (which validates the loopback request again) and the MCP server (tool schema).

export const IMAGE_GEN_TOOL_NAME = 'generate_image';

/**
 * MCP server name partners see: tools show up as mcp__tellurion_image_gen__generate_image.
 * Lives here (no electron import) so toolDelivery.ts can use it without pulling in the key store;
 * scripts/real-cli-check.mjs bundles toolDelivery.ts with esbuild and runs it under plain Node.
 */
export const IMAGE_GEN_MCP_SERVER_NAME = 'tellurion_image_gen';

/** The only three `size` values the tool accepts (default `1024x1024`). */
export const IMAGE_TOOL_SIZES = ['1024x1024', '1536x1024', '1024x1536'] as const;
export type ImageToolSize = (typeof IMAGE_TOOL_SIZES)[number];
export const DEFAULT_IMAGE_TOOL_SIZE: ImageToolSize = '1024x1024';

export const MAX_IMAGE_PROMPT_CHARS = 2000;
/** Hard cap for one generated image (decoded bytes); larger images are rejected, never saved. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Hard cap for the loopback request body sent by the MCP server. */
export const MAX_IMAGE_REQUEST_BYTES = 16 * 1024;
/** Folder (inside the task cwd) where generated images are saved. */
export const IMAGE_OUTPUT_DIR = 'generated-images';

/**
 * Validate a prompt: must be a string, 1..2000 characters after trimming, and contain no
 * control characters other than tab / LF / CR. Returns the trimmed prompt or null.
 */
export function normalizeImagePrompt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IMAGE_PROMPT_CHARS) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Validate the optional `size` argument. Missing / null means the default `1024x1024`;
 * anything else must be one of IMAGE_TOOL_SIZES. Returns null for an invalid value.
 */
export function normalizeImageToolSize(value: unknown): ImageToolSize | null {
  if (value === undefined || value === null) return DEFAULT_IMAGE_TOOL_SIZE;
  if (typeof value === 'string' && (IMAGE_TOOL_SIZES as readonly string[]).includes(value)) {
    return value as ImageToolSize;
  }
  return null;
}
