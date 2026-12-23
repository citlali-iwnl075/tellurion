// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IMAGE_TOOL_SIZE,
  IMAGE_GEN_TOOL_NAME,
  IMAGE_OUTPUT_DIR,
  IMAGE_TOOL_SIZES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PROMPT_CHARS,
  MAX_IMAGE_REQUEST_BYTES,
  normalizeImagePrompt,
  normalizeImageToolSize,
} from '../../src/shared/imageGen/tool';

describe('image generation tool contract (S195)', () => {
  it('names the tool generate_image and offers exactly three sizes', () => {
    expect(IMAGE_GEN_TOOL_NAME).toBe('generate_image');
    expect(IMAGE_TOOL_SIZES).toEqual(['1024x1024', '1536x1024', '1024x1536']);
    expect(DEFAULT_IMAGE_TOOL_SIZE).toBe('1024x1024');
    expect(IMAGE_TOOL_SIZES).toContain(DEFAULT_IMAGE_TOOL_SIZE);
  });

  it('pins the hard limits used by broker and provider', () => {
    expect(MAX_IMAGE_PROMPT_CHARS).toBe(2000);
    expect(MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_IMAGE_REQUEST_BYTES).toBe(16 * 1024);
    expect(IMAGE_OUTPUT_DIR).toBe('generated-images');
  });

  it('normalizes prompts: trims, rejects blank, non-string, control chars and oversize', () => {
    expect(normalizeImagePrompt('  a red fox  ')).toBe('a red fox');
    expect(normalizeImagePrompt('line one\nline two')).toBe('line one\nline two');
    expect(normalizeImagePrompt('')).toBeNull();
    expect(normalizeImagePrompt('   \n\t ')).toBeNull();
    expect(normalizeImagePrompt(undefined)).toBeNull();
    expect(normalizeImagePrompt(null)).toBeNull();
    expect(normalizeImagePrompt(42)).toBeNull();
    expect(normalizeImagePrompt({})).toBeNull();
    expect(normalizeImagePrompt('bad\u0000prompt')).toBeNull();
    expect(normalizeImagePrompt('bad\u001b[31m')).toBeNull();
    expect(normalizeImagePrompt('x'.repeat(MAX_IMAGE_PROMPT_CHARS))).toBe('x'.repeat(MAX_IMAGE_PROMPT_CHARS));
    expect(normalizeImagePrompt('x'.repeat(MAX_IMAGE_PROMPT_CHARS + 1))).toBeNull();
    // Trimming happens before the length check.
    expect(normalizeImagePrompt(`  ${'x'.repeat(MAX_IMAGE_PROMPT_CHARS)}  `)).toBe('x'.repeat(MAX_IMAGE_PROMPT_CHARS));
  });

  it('normalizes sizes: undefined/null fall back to the default, anything else must match exactly', () => {
    expect(normalizeImageToolSize(undefined)).toBe('1024x1024');
    expect(normalizeImageToolSize(null)).toBe('1024x1024');
    expect(normalizeImageToolSize('1024x1024')).toBe('1024x1024');
    expect(normalizeImageToolSize('1536x1024')).toBe('1536x1024');
    expect(normalizeImageToolSize('1024x1536')).toBe('1024x1536');
    expect(normalizeImageToolSize('512x512')).toBeNull();
    expect(normalizeImageToolSize('1792x1024')).toBeNull();
    expect(normalizeImageToolSize('1024X1024')).toBeNull();
    expect(normalizeImageToolSize(' 1024x1024 ')).toBeNull();
    expect(normalizeImageToolSize(1024)).toBeNull();
    expect(normalizeImageToolSize({})).toBeNull();
  });
});
