import { describe, expect, it } from 'vitest';
import {
  CUSTOM_MODEL_ID_RE,
  CUSTOM_MODEL_PARTNERS,
  MAX_CUSTOM_MODELS_PER_PARTNER,
  MAX_CUSTOM_MODEL_ID_LENGTH,
  emptyCustomModels,
  isCustomModelPartner,
  isValidCustomModelId,
  mergeCustomModels,
  normalizeCustomModels,
  validateCustomModelList,
} from '../../src/shared/customModels/types';

describe('custom model id rules (S198 #135)', () => {
  it('lists exactly the four built-in partners', () => {
    expect([...CUSTOM_MODEL_PARTNERS]).toEqual(['claude', 'codex', 'gemini', 'deepseek']);
    for (const id of CUSTOM_MODEL_PARTNERS) expect(isCustomModelPartner(id)).toBe(true);
    expect(isCustomModelPartner('custom-api-1')).toBe(false);
    expect(isCustomModelPartner('CLAUDE')).toBe(false);
    expect(isCustomModelPartner('')).toBe(false);
    expect(isCustomModelPartner(null)).toBe(false);
    expect(isCustomModelPartner(7)).toBe(false);
  });

  it('accepts letters, digits and . _ - : / up to 64 characters', () => {
    expect(MAX_CUSTOM_MODEL_ID_LENGTH).toBe(64);
    for (const id of [
      'gpt-6.3',
      'claude-opus-4-9',
      'deepseek_v5',
      'gemini/next:beta',
      'Qwen3-235B-A22B',
      'a',
      'a'.repeat(64),
      '0-start-with-digit',
    ]) {
      expect(isValidCustomModelId(id), id).toBe(true);
    }
    expect(CUSTOM_MODEL_ID_RE.test('a'.repeat(65))).toBe(false);
    expect(isValidCustomModelId('a'.repeat(65))).toBe(false);
  });

  it('rejects empty, non-string and unsafe ids', () => {
    for (const bad of [
      '',
      'has space',
      'tab\there',
      'line\nbreak',
      '中文模型',
      'a$b',
      'a;rm -rf',
      'a&b',
      'a|b',
      'a+b',
      'a=b',
      'a%20b',
      'a"b',
      "a'b",
      'a<b>',
      'a\\b',
      'a@b',
      'a#b',
      'a?b',
      'a*b',
      'a(b)',
    ]) {
      expect(isValidCustomModelId(bad), JSON.stringify(bad)).toBe(false);
    }
    // Leading punctuation is rejected (same start rule as providers:setDefaults' slug).
    expect(isValidCustomModelId('.leading')).toBe(false);
    expect(isValidCustomModelId('-leading')).toBe(false);
    expect(isValidCustomModelId('_leading')).toBe(false);
    expect(isValidCustomModelId(':leading')).toBe(false);
    expect(isValidCustomModelId('/leading')).toBe(false);
    expect(isValidCustomModelId(42)).toBe(false);
    expect(isValidCustomModelId(null)).toBe(false);
    expect(isValidCustomModelId(undefined)).toBe(false);
    expect(isValidCustomModelId({})).toBe(false);
  });

  it('emptyCustomModels() has all four partners with fresh arrays', () => {
    const a = emptyCustomModels();
    expect(a).toEqual({ claude: [], codex: [], gemini: [], deepseek: [] });
    a.claude.push('x');
    expect(emptyCustomModels().claude).toEqual([]);
  });

  it('validateCustomModelList dedupes, rejects bad ids and enforces the 20 cap', () => {
    expect(MAX_CUSTOM_MODELS_PER_PARTNER).toBe(20);
    expect(validateCustomModelList(['deepseek-v5', 'deepseek-v5', 'gpt-7'])).toEqual({
      ok: true,
      data: ['deepseek-v5', 'gpt-7'],
    });
    expect(validateCustomModelList([])).toEqual({ ok: true, data: [] });
    expect(validateCustomModelList('deepseek-v5')).toEqual({ ok: false, code: 'INVALID' });
    expect(validateCustomModelList(null)).toEqual({ ok: false, code: 'INVALID' });
    expect(validateCustomModelList([1])).toEqual({ ok: false, code: 'INVALID' });
    expect(validateCustomModelList(['ok', 'bad id'])).toEqual({ ok: false, code: 'INVALID' });
    expect(validateCustomModelList(['ok', 'ok bad'])).toEqual({ ok: false, code: 'INVALID' });
    const twenty = Array.from({ length: 20 }, (_, i) => `model-${i}`);
    expect(validateCustomModelList(twenty)).toEqual({ ok: true, data: twenty });
    // 21 distinct ids is over the limit even though every id is valid.
    expect(validateCustomModelList([...twenty, 'model-20'])).toEqual({ ok: false, code: 'LIMIT' });
  });

  it('normalizeCustomModels drops bad entries, dedupes and stops at 20 per partner', () => {
    const raw = {
      claude: ['claude-next', 'bad id', 'claude-next', 7, 'claude-v5'],
      codex: Array.from({ length: 25 }, (_, i) => `gpt-next-${i}`),
      gemini: 'not-an-array',
      unknown: ['ignored'],
    };
    const out = normalizeCustomModels(raw);
    expect(out.claude).toEqual(['claude-next', 'claude-v5']);
    expect(out.codex).toHaveLength(20);
    expect(out.codex[0]).toBe('gpt-next-0');
    expect(out.codex[19]).toBe('gpt-next-19');
    expect(out.gemini).toEqual([]);
    expect(out.deepseek).toEqual([]);
    expect(Object.keys(out).sort()).toEqual(['claude', 'codex', 'deepseek', 'gemini']);
    expect(normalizeCustomModels(null)).toEqual(emptyCustomModels());
    expect(normalizeCustomModels([])).toEqual(emptyCustomModels());
    expect(normalizeCustomModels('x')).toEqual(emptyCustomModels());
  });

  it('mergeCustomModels appends unseen ids for built-in partners without mutating the input', () => {
    const base = { id: 'deepseek', name: 'DeepSeek API', models: ['deepseek-v4-pro', 'deepseek-v4-flash'] };
    const merged = mergeCustomModels(base, ['deepseek-v4-flash', 'deepseek-v5', 'deepseek-v5', 'bad id']);
    expect(merged.models).toEqual(['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v5']);
    expect(base.models).toEqual(['deepseek-v4-pro', 'deepseek-v4-flash']);
    expect(merged).not.toBe(base);
    // Nothing to add → the same object is returned.
    expect(mergeCustomModels(base, [])).toBe(base);
    expect(mergeCustomModels(base, ['deepseek-v4-pro'])).toBe(base);
    expect(mergeCustomModels(base, ['bad id'])).toBe(base);
    // Custom API partners are left alone.
    const custom = { id: 'custom-123', name: 'My API', models: ['my-model'] };
    expect(mergeCustomModels(custom, ['other-model'])).toBe(custom);
  });
});
