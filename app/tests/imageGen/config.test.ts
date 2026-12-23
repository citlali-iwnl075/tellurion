// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  arkImageOrigin,
  DEFAULT_ARK_IMAGE_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SETTINGS,
  DEFAULT_OPENAI_IMAGE_MODEL,
  defaultImageModel,
  IMAGE_MODELS,
  IMAGE_VENDORS,
  IMAGE_VENDOR_ORIGINS,
  imageApiOrigin,
  imageArkEndpointFor,
  imageGenConfigFrom,
  imageModelSpec,
  imageModelsOf,
  isImageArkEndpointId,
  isImageVendor,
  miniMaxImageOrigin,
  normalizeImageGenSettings,
  openAiImageOrigin,
  parseImageGenSettings,
} from '../../src/shared/imageGen/config';

describe('image model catalogue', () => {
  it('lists minimax, ark and openai with a default model per vendor', () => {
    expect(IMAGE_VENDORS).toEqual(['minimax', 'ark', 'openai']);
    expect(IMAGE_VENDORS.every(isImageVendor)).toBe(true);
    expect(IMAGE_MODELS.length).toBeGreaterThanOrEqual(3);
    const ids = IMAGE_MODELS.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const model of IMAGE_MODELS) {
      expect(IMAGE_VENDORS).toContain(model.vendor);
      expect(model.id.trim()).toBe(model.id);
      expect(model.id.length).toBeGreaterThan(0);
    }
    for (const vendor of IMAGE_VENDORS) {
      const models = imageModelsOf(vendor);
      expect(models.length).toBeGreaterThan(0);
      expect(models.some((model) => model.id === defaultImageModel(vendor))).toBe(true);
      expect(imageModelSpec(defaultImageModel(vendor))?.vendor).toBe(vendor);
      expect(IMAGE_VENDOR_ORIGINS[vendor].length).toBeGreaterThan(0);
    }
    expect(defaultImageModel('minimax')).toBe(DEFAULT_IMAGE_MODEL);
    expect(defaultImageModel('ark')).toBe(DEFAULT_ARK_IMAGE_MODEL);
    expect(defaultImageModel('openai')).toBe(DEFAULT_OPENAI_IMAGE_MODEL);
    expect(imageModelSpec('nope')).toBeUndefined();
    expect(isImageVendor('gemini')).toBe(false);
    expect(isImageVendor(null)).toBe(false);
  });

  it('recognises vendor origins and rejects look-alikes', () => {
    expect(miniMaxImageOrigin('https://api.minimaxi.com/v1')).toBe('https://api.minimaxi.com');
    expect(miniMaxImageOrigin('https://api.minimax.io')).toBe('https://api.minimax.io');
    expect(miniMaxImageOrigin('https://api.minimax.chat/v1')).toBe('https://api.minimax.chat');
    expect(miniMaxImageOrigin('http://api.minimaxi.com')).toBeNull();
    expect(miniMaxImageOrigin('https://api.minimaxi.com.evil.example')).toBeNull();
    expect(miniMaxImageOrigin('https://user:pass@api.minimaxi.com')).toBeNull();
    expect(miniMaxImageOrigin('')).toBeNull();
    expect(miniMaxImageOrigin(null)).toBeNull();

    expect(arkImageOrigin('https://ark.cn-beijing.volces.com/api/v3')).toBe('https://ark.cn-beijing.volces.com');
    expect(arkImageOrigin('https://ark.ap-southeast.bytepluses.com/api/v3')).toBe('https://ark.ap-southeast.bytepluses.com');
    expect(arkImageOrigin('https://ark.cn-beijing.volces.com.evil.example')).toBeNull();
    expect(arkImageOrigin('https://evil.example/ark.cn-beijing.volces.com')).toBeNull();
    expect(arkImageOrigin('http://ark.cn-beijing.volces.com')).toBeNull();

    expect(openAiImageOrigin('https://api.openai.com/v1')).toBe('https://api.openai.com');
    expect(openAiImageOrigin('https://api.openai.com.evil.example')).toBeNull();
    expect(openAiImageOrigin('https://evil.example')).toBeNull();
    expect(openAiImageOrigin('https://api.openai.com:8443/v1')).toBe('https://api.openai.com:8443');

    expect(imageApiOrigin('https://api.minimaxi.com/v1')).toEqual({ origin: 'https://api.minimaxi.com', vendor: 'minimax' });
    expect(imageApiOrigin('https://ark.cn-beijing.volces.com/api/v3')).toEqual({
      origin: 'https://ark.cn-beijing.volces.com',
      vendor: 'ark',
    });
    expect(imageApiOrigin('https://api.openai.com/v1')).toEqual({ origin: 'https://api.openai.com', vendor: 'openai' });
    expect(imageApiOrigin('https://evil.example')).toBeNull();
  });

  it('keeps an Ark endpoint only on Ark models', () => {
    expect(isImageArkEndpointId('ep-20261216123456-abcde')).toBe(true);
    expect(isImageArkEndpointId('ep-123')).toBe(false);
    expect(isImageArkEndpointId('doubao-seedream-5-5-261028')).toBe(false);
    expect(imageArkEndpointFor('doubao-seedream-5-5-261028', 'ep-20261216123456-abcde')).toBe('ep-20261216123456-abcde');
    expect(imageArkEndpointFor('image-01', 'ep-20261216123456-abcde')).toBeUndefined();
    expect(imageArkEndpointFor('gpt-image-1', 'ep-20261216123456-abcde')).toBeUndefined();
    expect(imageArkEndpointFor('doubao-seedream-5-5-261028', 'not-an-endpoint')).toBeUndefined();
  });
});

describe('normalizeImageGenSettings', () => {
  it('treats missing or malformed input as off', () => {
    expect(DEFAULT_IMAGE_SETTINGS).toEqual({ enabled: false });
    for (const bad of [undefined, null, 'text', 42, [], true]) {
      expect(normalizeImageGenSettings(bad)).toEqual({ enabled: false });
    }
    expect(parseImageGenSettings(undefined)).toEqual({ enabled: false });
    expect(parseImageGenSettings('not json')).toEqual({ enabled: false });
    expect(parseImageGenSettings('[]')).toEqual({ enabled: false });
  });

  it('saves validated settings and normalizes each vendor origin', () => {
    const minimax = normalizeImageGenSettings({
      enabled: true,
      vendor: 'minimax',
      model: 'image-01',
      origin: 'https://api.minimaxi.com/v1',
      extra: 'ignored',
    });
    expect(minimax).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'image-01',
      origin: 'https://api.minimaxi.com',
    });

    expect(
      normalizeImageGenSettings({
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedream-5-5-261028',
        origin: 'https://ark.cn-beijing.volces.com/api/v3',
        endpoint: 'ep-20261216123456-abcde',
      })
    ).toEqual({
      enabled: true,
      vendor: 'ark',
      model: 'doubao-seedream-5-5-261028',
      origin: 'https://ark.cn-beijing.volces.com',
      endpoint: 'ep-20261216123456-abcde',
    });

    expect(
      normalizeImageGenSettings({
        enabled: true,
        vendor: 'openai',
        model: 'dall-e-3',
        origin: 'https://api.openai.com/v1',
      })
    ).toEqual({ enabled: true, vendor: 'openai', model: 'dall-e-3', origin: 'https://api.openai.com' });
  });

  it('drops the Ark endpoint on non-Ark vendors and rejects mixed combinations', () => {
    expect(
      normalizeImageGenSettings({
        enabled: true,
        vendor: 'minimax',
        model: 'minimax-h3-image',
        origin: 'https://api.minimaxi.com',
        endpoint: 'ep-20261216123456-abcde',
      })
    ).toEqual({ enabled: true, vendor: 'minimax', model: 'minimax-h3-image', origin: 'https://api.minimaxi.com' });

    // model belongs to another vendor: selection is invalid, enabled stays false
    expect(
      normalizeImageGenSettings({
        enabled: true,
        vendor: 'ark',
        model: 'image-01',
        origin: 'https://api.minimaxi.com',
      })
    ).toEqual({ enabled: false, vendor: 'ark' });

    // origin belongs to another vendor
    expect(
      normalizeImageGenSettings({
        enabled: true,
        vendor: 'minimax',
        model: 'image-01',
        origin: 'https://ark.cn-beijing.volces.com',
      })
    ).toEqual({ enabled: false, vendor: 'minimax', model: 'image-01' });

    // unknown model; an unknown vendor falls back to the model's vendor (same as videoGen)
    expect(normalizeImageGenSettings({ enabled: true, vendor: 'minimax', model: 'nope', origin: 'https://api.minimaxi.com' })).toEqual({
      enabled: false,
      vendor: 'minimax',
    });
    expect(normalizeImageGenSettings({ enabled: true, vendor: 'gemini', model: 'image-01', origin: 'https://api.minimaxi.com' })).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'image-01',
      origin: 'https://api.minimaxi.com',
    });

    // enabled requires a usable vendor+model+origin
    expect(normalizeImageGenSettings({ enabled: true, vendor: 'minimax', model: 'image-01' })).toEqual({
      enabled: false,
      vendor: 'minimax',
      model: 'image-01',
    });
    expect(normalizeImageGenSettings({ enabled: true, origin: 'https://api.minimaxi.com' })).toEqual({ enabled: false });
  });

  it('derives the vendor from the model when vendor is absent', () => {
    expect(
      normalizeImageGenSettings({ enabled: true, model: 'gpt-image-1', origin: 'https://api.openai.com' })
    ).toEqual({ enabled: true, vendor: 'openai', model: 'gpt-image-1', origin: 'https://api.openai.com' });
  });
});

describe('imageGenConfigFrom', () => {
  const SETTINGS = {
    enabled: true,
    vendor: 'ark' as const,
    model: 'doubao-seedream-5-5-261028',
    origin: 'https://ark.cn-beijing.volces.com',
    endpoint: 'ep-20261216123456-abcde',
  };

  it('returns null while off, without a key, or with inconsistent settings', () => {
    expect(imageGenConfigFrom(SETTINGS, 'test-key-0000')).not.toBeNull();
    expect(imageGenConfigFrom({ ...SETTINGS, enabled: false }, 'test-key-0000')).toBeNull();
    expect(imageGenConfigFrom(SETTINGS, '')).toBeNull();
    expect(imageGenConfigFrom(SETTINGS, '   ')).toBeNull();
    expect(imageGenConfigFrom(SETTINGS, null)).toBeNull();
    expect(imageGenConfigFrom({ ...SETTINGS, model: 'image-01' }, 'test-key-0000')).toBeNull();
    expect(imageGenConfigFrom({ ...SETTINGS, origin: 'https://api.minimaxi.com' }, 'test-key-0000')).toBeNull();
    expect(imageGenConfigFrom({ ...SETTINGS, origin: 'https://evil.example' }, 'test-key-0000')).toBeNull();
  });

  it('returns the validated config with the trimmed key', () => {
    expect(imageGenConfigFrom(SETTINGS, '  test-key-0000  ')).toEqual({
      origin: 'https://ark.cn-beijing.volces.com',
      apiKey: 'test-key-0000',
      model: 'doubao-seedream-5-5-261028',
      endpoint: 'ep-20261216123456-abcde',
    });
    const minimax = imageGenConfigFrom(
      { enabled: true, vendor: 'minimax', model: 'image-01', origin: 'https://api.minimaxi.com' },
      'test-key-0000'
    );
    expect(minimax).toEqual({
      origin: 'https://api.minimaxi.com',
      apiKey: 'test-key-0000',
      model: 'image-01',
    });
    expect(minimax?.endpoint).toBeUndefined();
  });
});
