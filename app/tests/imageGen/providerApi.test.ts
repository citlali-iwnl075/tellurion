// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildImageRequest,
  generateImageWithVendor,
  type ImageGenFetch,
} from '../../src/main/imageGen/providerApi';
import type { ImageGenConfig } from '../../src/shared/imageGen/types';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PNG_B64 = PNG_BYTES.toString('base64');
const KEY = 'sk-test-secret-key-0000';

const MINIMAX: ImageGenConfig = {
  origin: 'https://api.minimaxi.com/v1',
  apiKey: KEY,
  model: 'image-01',
};
const MINIMAX_H3: ImageGenConfig = {
  origin: 'https://api.minimaxi.com',
  apiKey: KEY,
  model: 'minimax-h3-image',
};
const ARK: ImageGenConfig = {
  origin: 'https://ark.cn-beijing.volces.com',
  apiKey: KEY,
  model: 'doubao-seedream-5-5-261028',
};
const ARK_EP: ImageGenConfig = { ...ARK, endpoint: 'ep-20261216-abcd' };
const OPENAI_GPT: ImageGenConfig = {
  origin: 'https://api.openai.com/v1',
  apiKey: KEY,
  model: 'gpt-image-1',
};
const OPENAI_DALLE: ImageGenConfig = {
  origin: 'https://api.openai.com',
  apiKey: KEY,
  model: 'dall-e-3',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function recordingFetch(respond: () => Response): { fetch: ImageGenFetch; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch: ImageGenFetch = async (url, init) => {
    calls.push({ url, init });
    return respond();
  };
  return { fetch, calls };
}

describe('buildImageRequest (S195)', () => {
  it('minimax image-01 uses /v1/image_generation with base64 + aspect_ratio', () => {
    const spec = buildImageRequest(MINIMAX, 'a cat', '1024x1024');
    expect(spec).not.toBeNull();
    // Origin is the https origin without the /v1 suffix.
    expect(spec?.url).toBe('https://api.minimaxi.com/v1/image_generation');
    expect(spec?.headers).toEqual({
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(spec?.body).toEqual({
      model: 'image-01',
      prompt: 'a cat',
      n: 1,
      response_format: 'base64',
      aspect_ratio: '1:1',
    });
    expect(buildImageRequest(MINIMAX, 'a cat', '1536x1024')?.body.aspect_ratio).toBe('3:2');
    expect(buildImageRequest(MINIMAX, 'a cat', '1024x1536')?.body.aspect_ratio).toBe('2:3');
  });

  it('minimax image-01 truncates prompts to 1500 chars', () => {
    const long = 'y'.repeat(1600);
    const spec = buildImageRequest(MINIMAX, long, '1024x1024');
    expect(spec?.body.prompt).toBe('y'.repeat(1500));
  });

  it('minimax-h3-image uses /v1/images/generations with b64_json and size', () => {
    const spec = buildImageRequest(MINIMAX_H3, 'a dog', '1536x1024');
    expect(spec?.url).toBe('https://api.minimaxi.com/v1/images/generations');
    expect(spec?.body).toEqual({
      model: 'minimax-h3-image',
      prompt: 'a dog',
      n: 1,
      size: '1536x1024',
      response_format: 'b64_json',
    });
  });

  it('ark uses /api/v3/images/generations, no watermark, model or endpoint id', () => {
    const plain = buildImageRequest(ARK, 'a mountain', '1024x1536');
    expect(plain?.url).toBe('https://ark.cn-beijing.volces.com/api/v3/images/generations');
    expect(plain?.body).toEqual({
      model: 'doubao-seedream-5-5-261028',
      prompt: 'a mountain',
      size: '1024x1536',
      response_format: 'b64_json',
      watermark: false,
    });
    expect(buildImageRequest(ARK_EP, 'a mountain', '1024x1024')?.body.model).toBe('ep-20261216-abcd');
  });

  it('openai gpt-image-1 posts size directly without response_format', () => {
    const spec = buildImageRequest(OPENAI_GPT, 'a robot', '1536x1024');
    expect(spec?.url).toBe('https://api.openai.com/v1/images/generations');
    expect(spec?.body).toEqual({ model: 'gpt-image-1', prompt: 'a robot', n: 1, size: '1536x1024' });
  });

  it('openai dall-e-3 maps the tool sizes and asks for b64_json', () => {
    expect(buildImageRequest(OPENAI_DALLE, 'a robot', '1536x1024')?.body).toEqual({
      model: 'dall-e-3',
      prompt: 'a robot',
      n: 1,
      size: '1792x1024',
      response_format: 'b64_json',
    });
    expect(buildImageRequest(OPENAI_DALLE, 'a robot', '1024x1536')?.body.size).toBe('1024x1792');
    expect(buildImageRequest(OPENAI_DALLE, 'a robot', '1024x1024')?.body.size).toBe('1024x1024');
  });

  it('rejects unknown model, mismatched origin/vendor, non-whitelisted origin and empty key', () => {
    expect(buildImageRequest({ ...MINIMAX, model: 'nope' }, 'a', '1024x1024')).toBeNull();
    expect(buildImageRequest({ ...MINIMAX, origin: 'https://api.openai.com' }, 'a', '1024x1024')).toBeNull();
    expect(buildImageRequest({ ...MINIMAX, origin: 'https://evil.example.com' }, 'a', '1024x1024')).toBeNull();
    expect(buildImageRequest({ ...MINIMAX, apiKey: '   ' }, 'a', '1024x1024')).toBeNull();
    // Any host that matches the vendor rule is accepted (imageApiOrigin owns the whitelist).
    expect(buildImageRequest({ ...MINIMAX, origin: 'https://api.minimax.io' }, 'a', '1024x1024')?.url).toBe(
      'https://api.minimax.io/v1/image_generation'
    );
  });
});

describe('generateImageWithVendor (S195)', () => {
  it('minimax image-01 reads data.image_base64 and returns decoded PNG bytes', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({ base_resp: { status_code: 0 }, data: { image_base64: [PNG_B64] } })
    );
    const result = await generateImageWithVendor({ config: MINIMAX, prompt: 'a cat' }, { fetch });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.image.mime).toBe('image/png');
      expect(result.image.ext).toBe('png');
      expect(result.image.bytes.length).toBe(PNG_BYTES.length);
      expect(Buffer.from(result.image.bytes).equals(PNG_BYTES)).toBe(true);
      // Result never echoes the key or the upstream body.
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(result)).not.toContain('base_resp');
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.minimaxi.com/v1/image_generation');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.redirect).toBe('error');
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    // Default size applied when omitted.
    expect(body.aspect_ratio).toBe('1:1');
    expect(body.model).toBe('image-01');
  });

  it('openai reads data[0].b64_json', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ data: [{ b64_json: PNG_B64 }] }));
    const result = await generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a robot', size: '1024x1536' }, { fetch });
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe('https://api.openai.com/v1/images/generations');
    expect(JSON.parse(String(calls[0].init?.body)).size).toBe('1024x1536');
  });

  it('maps HTTP status: 401/403 auth, 429 rate limit, others provider error', async () => {
    const make = (status: number) =>
      generateImageWithVendor({ config: MINIMAX, prompt: 'a' }, { fetch: async () => jsonResponse({}, status) });
    expect(await make(401)).toEqual({ ok: false, code: 'PROVIDER_AUTH' });
    expect(await make(403)).toEqual({ ok: false, code: 'PROVIDER_AUTH' });
    expect(await make(429)).toEqual({ ok: false, code: 'PROVIDER_RATE_LIMIT' });
    expect(await make(500)).toEqual({ ok: false, code: 'PROVIDER_ERROR' });
    expect(await make(400)).toEqual({ ok: false, code: 'PROVIDER_ERROR' });
  });

  it('fetch rejection is PROVIDER_ERROR; aborting the signal is PROVIDER_TIMEOUT', async () => {
    const boom = await generateImageWithVendor(
      { config: MINIMAX, prompt: 'a' },
      { fetch: async () => Promise.reject(new Error('network down')) }
    );
    expect(boom).toEqual({ ok: false, code: 'PROVIDER_ERROR' });

    const hanging: ImageGenFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(new Error('aborted'));
        else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const timedOut = await generateImageWithVendor({ config: MINIMAX, prompt: 'a' }, { fetch: hanging, timeoutMs: 15 });
    expect(timedOut).toEqual({ ok: false, code: 'PROVIDER_TIMEOUT' });
  });

  it('non-whitelisted origin is ORIGIN_NOT_ALLOWED; vendor mismatch is INVALID_CONFIG', async () => {
    const calls: string[] = [];
    const fetch: ImageGenFetch = async (url) => {
      calls.push(url);
      return jsonResponse({});
    };
    expect(
      await generateImageWithVendor({ config: { ...MINIMAX, origin: 'https://evil.example.com' }, prompt: 'a' }, { fetch })
    ).toEqual({ ok: false, code: 'ORIGIN_NOT_ALLOWED' });
    expect(
      await generateImageWithVendor({ config: { ...MINIMAX, origin: 'https://api.openai.com' }, prompt: 'a' }, { fetch })
    ).toEqual({ ok: false, code: 'INVALID_CONFIG' });
    expect(await generateImageWithVendor({ config: { ...MINIMAX, model: 'nope' }, prompt: 'a' }, { fetch })).toEqual({
      ok: false,
      code: 'INVALID_CONFIG',
    });
    // Nothing was ever sent to the network for rejected configs.
    expect(calls).toEqual([]);
  });

  it('bad JSON, invalid base64, missing data and empty image are BAD_RESPONSE', async () => {
    const bad = async (res: Response) =>
      generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a' }, { fetch: async () => res });
    expect(await bad(new Response('<html>oops</html>', { status: 200 }))).toEqual({ ok: false, code: 'BAD_RESPONSE' });
    expect(await bad(jsonResponse({ data: [{ b64_json: '!!!not-base64!!!' }] }))).toEqual({
      ok: false,
      code: 'BAD_RESPONSE',
    });
    expect(await bad(jsonResponse({ data: [] }))).toEqual({ ok: false, code: 'BAD_RESPONSE' });
    expect(await bad(jsonResponse({ data: [{ b64_json: '' }] }))).toEqual({ ok: false, code: 'BAD_RESPONSE' });
    expect(await bad(jsonResponse([]))).toEqual({ ok: false, code: 'BAD_RESPONSE' });
  });

  it('minimax image-01 non-zero base_resp.status_code is PROVIDER_ERROR', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({ base_resp: { status_code: 1004, status_msg: 'auth failed' }, data: { image_base64: [PNG_B64] } })
    );
    const result = await generateImageWithVendor({ config: MINIMAX, prompt: 'a' }, { fetch });
    expect(result).toEqual({ ok: false, code: 'PROVIDER_ERROR' });
  });

  it('rejects bytes that are not PNG/JPEG/WebP/GIF', async () => {
    const notImage = Buffer.from('hello world!').toString('base64');
    const { fetch } = recordingFetch(() => jsonResponse({ data: [{ b64_json: notImage }] }));
    expect(await generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a' }, { fetch })).toEqual({
      ok: false,
      code: 'UNSUPPORTED_IMAGE',
    });
  });

  it('accepts JPEG, WebP and GIF magic bytes', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
    const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]);
    const each = async (bytes: Buffer) => {
      const { fetch } = recordingFetch(() => jsonResponse({ data: [{ b64_json: bytes.toString('base64') }] }));
      const result = await generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a' }, { fetch });
      return result.ok ? `${result.image.mime}:${result.image.ext}` : result.code;
    };
    expect(await each(jpeg)).toBe('image/jpeg:jpg');
    expect(await each(webp)).toBe('image/webp:webp');
    expect(await each(gif)).toBe('image/gif:gif');
  });

  it('enforces the decoded image byte cap (IMAGE_TOO_LARGE)', async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ data: [{ b64_json: PNG_B64 }] }));
    expect(await generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a' }, { fetch, maxImageBytes: 4 })).toEqual({
      ok: false,
      code: 'IMAGE_TOO_LARGE',
    });
  });

  it('stops reading a gigantic upstream response (IMAGE_TOO_LARGE)', async () => {
    const huge = JSON.stringify({ data: [{ b64_json: 'A'.repeat(70000) }] });
    const { fetch } = recordingFetch(() => new Response(huge, { status: 200 }));
    expect(await generateImageWithVendor({ config: OPENAI_GPT, prompt: 'a' }, { fetch, maxImageBytes: 3 })).toEqual({
      ok: false,
      code: 'IMAGE_TOO_LARGE',
    });
  });
});
