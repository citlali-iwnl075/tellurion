import { beforeEach, describe, expect, it } from 'vitest';
import { PARTNERS } from '@/mock/data';
import { effortsFor, fitEffort } from '@/lib/effortLevels';
import { resetPartnerSettings, resolvePartner, setPartnerDefaults } from '@/lib/partnerSettings';

const base = (id: string) => PARTNERS.find((p) => p.id === id)!;

describe('每家、每个模型有自己的思考档位', () => {
  beforeEach(() => resetPartnerSettings());

  it('Claude Code 有 xhigh；Codex 只有 gpt-6.3-astra 有 persistent；DeepSeek 是 none / low / high / max；哈基米按 Antigravity 模型', () => {
    expect(effortsFor(base('claude'), 'opus')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']);
    expect(effortsFor(base('claude'), 'sonnet')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(base('claude').models).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(effortsFor(base('claude'), 'fable')).toContain('ultracode');
    expect(fitEffort('ultracode', effortsFor(base('claude'), 'haiku'))).toBe('max');
    expect(effortsFor(base('codex'), 'gpt-6.3-astra')).toContain('persistent');
    expect(effortsFor(base('codex'), 'gpt-6.2-sol')).toContain('ultra');
    expect(effortsFor(base('codex'), 'gpt-6.2-sol')).not.toContain('persistent');
    expect(effortsFor(base('codex'), 'gpt-6-luna')).not.toContain('ultra');
    expect(effortsFor(base('deepseek'), 'deepseek-flash')).toEqual(['none', 'low', 'high', 'max']);
    expect(effortsFor(base('gemini'), 'gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(effortsFor(base('gemini'), 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
  });

  it('换到没有该档位的模型时，退到最接近的较低档', () => {
    expect(fitEffort('persistent', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('max');
    expect(fitEffort('medium', ['none', 'low', 'high', 'max'])).toBe('low');
    expect(fitEffort('minimal', ['low', 'medium'])).toBe('low');

    setPartnerDefaults('codex', { model: 'gpt-6.3-astra', effort: 'persistent' });
    expect(resolvePartner(base('codex')).effort).toBe('persistent');
    setPartnerDefaults('codex', { model: 'gpt-6-luna' });
    const luna = resolvePartner(base('codex'));
    expect(luna.effort).toBe('max');
    expect(luna.efforts).not.toContain('persistent');
  });

  it('旧版存下、现在已不存在的模型名退回默认模型', () => {
    setPartnerDefaults('codex', { model: 'gpt-6.3-mini' });
    expect(resolvePartner(base('codex')).model).toBe('gpt-6.3-astra');
    setPartnerDefaults('gemini', { model: 'gemini-4-neon-medium' });
    expect(resolvePartner(base('gemini')).model).toBe('gemini-4-neon');
  });
});
