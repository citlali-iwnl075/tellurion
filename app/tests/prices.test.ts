// T7: 价格计算（data/prices/*.json → apiRate / apiCost / subscriptionPrice）。
// 时间一律用 Date.UTC 构造，避免依赖电脑时区。
import { describe, expect, it } from 'vitest';
import type { Currency, FxTable } from '@/lib/usage';
import { apiCost, apiRate, subscriptionPrice } from '@/lib/prices';

/** 1 美元 = 7.2 人民币 = 32 新台币 = 150 日元（测试用固定汇率）。 */
const FX: FxTable = { TWD: 32, CNY: 7.2, USD: 1, JPY: 150 };

/** 2026-12-16（周三）北京时间 HH:MM → UTC 的 Date。 */
function beijingWed(hour: number, minute: number): Date {
  return new Date(Date.UTC(2026, 11, 16, hour - 8, minute));
}

/** 2026-12-19（周六）北京时间 HH:MM → UTC 的 Date。 */
function beijingSat(hour: number, minute: number): Date {
  return new Date(Date.UTC(2026, 11, 19, hour - 8, minute));
}

const ANY_AT = beijingWed(10, 0);

describe('apiRate：模型名称与 alias 匹配', () => {
  it('官方 model 名称匹配（不分大小写、不分 provider 大小写）', () => {
    expect(apiRate('DeepSeek', 'DEEPSEEK-FLASH')?.model).toBe('deepseek-flash');
    expect(apiRate('minimax', 'minimax-m4')?.model).toBe('MiniMax-M4');
    expect(apiRate('openai', 'GPT-6.3-ASTRA')?.model).toBe('gpt-6.3-astra');
    expect(apiRate('google', 'gemini-4-carbon')?.model).toBe('gemini-4-carbon');
  });

  it('用界面短名 alias 找得到：anthropic 的 opus / sonnet / haiku', () => {
    expect(apiRate('anthropic', 'opus')?.model).toBe('claude-opus-5-5');
    expect(apiRate('anthropic', 'SONNET')?.model).toBe('claude-sonnet-5-5');
    expect(apiRate('anthropic', 'Haiku')?.model).toBe('claude-haiku-5-5');
  });

  it('用界面短名 alias 找得到：openai 的 gpt-6.3、google 的 gemini-4-neon-medium / high', () => {
    expect(apiRate('openai', 'gpt-6.3')?.model).toBe('gpt-6.3-astra');
    expect(apiRate('google', 'gemini-4-neon-medium')?.model).toBe('gemini-4-neon');
    expect(apiRate('google', 'gemini-4-neon-high')?.model).toBe('gemini-4-neon');
  });

  it('找不到的模型回 null', () => {
    expect(apiRate('deepseek', 'no-such-model')).toBeNull();
    expect(apiRate('anthropic', 'gpt-6.3-astra')).toBeNull();
    expect(apiRate('unknown-provider', 'opus')).toBeNull();
    expect(apiRate('openai', '')).toBeNull();
  });

  it('pending 条目不会被用到', () => {
    expect(apiRate('openai', 'gpt-6.3-mini')).toBeNull();
    expect(apiRate('seedance', '*')).toBeNull();
    const cost = apiCost({
      provider: 'openai',
      model: 'gpt-6.3-mini',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(cost).toBeNull();
  });
});

describe('apiCost：DeepSeek 高峰／低谷（北京时间）', () => {
  it('周三 10:00 是高峰价', () => {
    const at = beijingWed(10, 0);
    expect(at.getUTCDay()).toBe(3);
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at,
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toEqual({ amount: 2, currency: 'CNY' }); // 高峰未命中输入 2 元 / 百万
  });

  it('周三 12:30 是低谷价', () => {
    const at = beijingWed(12, 30);
    expect(at.getUTCDay()).toBe(3);
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at,
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toEqual({ amount: 1, currency: 'CNY' }); // 低谷未命中输入 1 元 / 百万
  });

  it('周六 10:00 是低谷价（周末全天低谷）', () => {
    const at = beijingSat(10, 0);
    expect(at.getUTCDay()).toBe(6);
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at,
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toEqual({ amount: 1, currency: 'CNY' });
  });

  it('高峰混合计费：未命中输入 + 命中缓存 + 输出', () => {
    // deepseek-v4-pro 高峰（CNY）：未命中 9、命中 0.3、输出 27（每百万）
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      input: 1_000_000,
      cacheRead: 500_000,
      output: 100_000,
      at: beijingWed(16, 0),
      currency: 'CNY',
      fx: FX,
    });
    expect(cost?.currency).toBe('CNY');
    expect(cost?.amount ?? 0).toBeCloseTo(9 + 0.15 + 2.7, 10);
  });
});

describe('apiCost：换算与其他公司', () => {
  it('CNY→USD 换算正确', () => {
    // 周三 12:30 低谷，deepseek-flash 1M 未命中输入 = 1 CNY → 1 / 7.2 USD
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: beijingWed(12, 30),
      currency: 'USD',
      fx: FX,
    });
    expect(cost).not.toBeNull();
    expect(cost?.currency).toBe('USD');
    expect(cost?.amount ?? 0).toBeCloseTo(1 / 7.2, 10);
  });

  it('CNY→USD 换算正确（命中缓存与输出一起算）', () => {
    // 低谷 deepseek-v4-pro（CNY）：输入 2M × 4.5 + 缓存 1M × 0.15 + 输出 0.5M × 13.5 = 15.9 CNY
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      input: 2_000_000,
      cacheRead: 1_000_000,
      output: 500_000,
      at: beijingWed(12, 30),
      currency: 'USD',
      fx: FX,
    });
    expect(cost?.currency).toBe('USD');
    expect(cost?.amount ?? 0).toBeCloseTo(15.9 / 7.2, 10);
  });

  it('anthropic opus / sonnet / haiku 按官方美元单价计费', () => {
    const opus = apiCost({
      provider: 'anthropic',
      model: 'opus',
      input: 500_000,
      cacheRead: 1_000_000,
      output: 100_000,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    // 0.5 × 4 + 1 × 0.2 + 0.1 × 20 = 4.2
    expect(opus).toEqual({ amount: 4.2, currency: 'USD' });

    const sonnet = apiCost({
      provider: 'anthropic',
      model: 'sonnet',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(sonnet).toEqual({ amount: 2, currency: 'USD' });

    const haiku = apiCost({
      provider: 'anthropic',
      model: 'haiku',
      input: 0,
      cacheRead: 1_000_000,
      output: 0,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(haiku).toEqual({ amount: 0.01, currency: 'USD' });
  });

  it('openai gpt-6.3-astra（含 alias gpt-6.3）按官方美元单价计费', () => {
    const byOfficial = apiCost({
      provider: 'openai',
      model: 'gpt-6.3-astra',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(byOfficial).toEqual({ amount: 8, currency: 'USD' });

    const byAlias = apiCost({
      provider: 'openai',
      model: 'gpt-6.3',
      input: 0,
      cacheRead: 1_000_000,
      output: 1_000_000,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(byAlias).toEqual({ amount: 40.4, currency: 'USD' }); // 0.40 + 40
  });

  it('google gemini-4-neon（medium / high alias）与同代 carbon、hydrogen 按官方美元单价计费', () => {
    for (const alias of ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon']) {
      const cost = apiCost({
        provider: 'google',
        model: alias,
        input: 1_000_000,
        cacheRead: 0,
        output: 0,
        at: ANY_AT,
        currency: 'USD',
        fx: FX,
      });
      expect(cost).toEqual({ amount: 3, currency: 'USD' });
    }

    const carbon = apiCost({
      provider: 'google',
      model: 'gemini-4-carbon',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(carbon).toEqual({ amount: 4, currency: 'USD' });

    const hydrogen = apiCost({
      provider: 'google',
      model: 'gemini-4-hydrogen',
      input: 0,
      cacheRead: 1_000_000,
      output: 1_000_000,
      at: ANY_AT,
      currency: 'USD',
      fx: FX,
    });
    expect(hydrogen?.amount ?? 0).toBeCloseTo(0.075 + 7.5, 10);
  });

  it('没有峰谷设定的条目用 window:"all"，与 at 无关', () => {
    const base = {
      provider: 'anthropic',
      model: 'sonnet',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      currency: 'USD' as Currency,
      fx: FX,
    };
    const morning = apiCost({ ...base, at: beijingWed(10, 0) });
    const noon = apiCost({ ...base, at: beijingWed(12, 30) });
    const sat = apiCost({ ...base, at: beijingSat(10, 0) });
    expect(morning).toEqual(noon);
    expect(morning).toEqual(sat);
  });

  it('找不到的模型回 null', () => {
    const cost = apiCost({
      provider: 'deepseek',
      model: 'no-such-model',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toBeNull();
  });

  it('Seedance 视频条目一律回 null', () => {
    expect(apiRate('seedance', 'Doubao-Seedance-2.5')).not.toBeNull();
    const cost = apiCost({
      provider: 'seedance',
      model: 'Doubao-Seedance-2.5',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at: ANY_AT,
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toBeNull();
  });
});

describe('subscriptionPrice：订阅月费', () => {
  it('完全相符的 plan 优先（不会选到「Claude Pro 年缴」）', () => {
    expect(subscriptionPrice('anthropic', 'Claude Pro', 'USD', FX)).toBe(20);
  });

  it('同币种优先、同币种里 web 优先', () => {
    // 美金档有 web 100 与 app_store 124.99，取 web
    expect(subscriptionPrice('anthropic', 'Claude Max', 'USD', FX)).toBe(100);
    // 新台币档取 app_store 的 690，而不是拿美金 20 去换算
    expect(subscriptionPrice('anthropic', 'Claude Pro', 'TWD', FX)).toBe(690);
    // openai 的 ChatGPT Plus 美金 web 档已补 ok（官方 Help Center 文章写 US$20/月），同币种 web 优先于 app_store 的 19.99
    expect(subscriptionPrice('openai', 'ChatGPT Plus', 'USD', FX)).toBe(20);
  });

  it('plan 只有其他币种时，回传换算后的月费', () => {
    // 海螺AI 基础会员 ok 的只有 CNY 65（app_store）
    const price = subscriptionPrice('minimax', '海螺AI 基础会员', 'USD', FX);
    expect(price ?? 0).toBeCloseTo(65 / 7.2, 10);

    const twd = subscriptionPrice('minimax', 'M Plan Go', 'TWD', FX);
    // 没有 TWD 档：web 同币种最优先 → CNY 49 → 49 / 7.2 × 32
    expect(twd ?? 0).toBeCloseTo((49 / 7.2) * 32, 10);
  });

  it('找不到 plan 或只有 pending 条目时回 null', () => {
    expect(subscriptionPrice('anthropic', '不存在的方案', 'USD', FX)).toBeNull();
    expect(subscriptionPrice('unknown-provider', 'Claude Pro', 'USD', FX)).toBeNull();
    // 这笔只有 pending
    expect(subscriptionPrice('anthropic', '全部档位', 'CNY', FX)).toBeNull();
    // S288 已把合并列拆成各方案独立列，旧合并方案名查无此 plan → null
    expect(subscriptionPrice('google', 'Google AI Plus / AI Pro / AI Ultra', 'USD', FX)).toBeNull();
    expect(subscriptionPrice('openai', 'ChatGPT Pro 100 / 200 / 500', 'USD', FX)).toBeNull();
  });

  it('S288 合并列拆成各方案独立列后，openai Pro 与 google AI 的 USD/JPY web 档都是 ok', () => {
    // openai：ChatGPT Pro 100 / 200 / 500 USD web（官方 Help Center 文章 US$100／$200／$500 每月）
    expect(subscriptionPrice('openai', 'ChatGPT Pro 100', 'USD', FX)).toBe(100);
    expect(subscriptionPrice('openai', 'ChatGPT Pro 200', 'USD', FX)).toBe(200);
    expect(subscriptionPrice('openai', 'ChatGPT Pro 500', 'USD', FX)).toBe(500);
    // openai：Pro 的 JPY web 查无官方数字仍是 pending，不会盖掉既有 app_store 的 ok 价
    expect(subscriptionPrice('openai', 'ChatGPT Pro 100', 'JPY', FX)).toBe(16800);

    // google：USD web 各方案独立列（官方定价 feed ALL_US：AI Plus $4.99、AI Pro $19.99、Ultra 5x $99.99、Ultra 20x $199.99）
    expect(subscriptionPrice('google', 'Google AI Plus (2 TB)', 'USD', FX)).toBe(4.99);
    expect(subscriptionPrice('google', 'Google AI Pro (5 TB)', 'USD', FX)).toBe(19.99);
    expect(subscriptionPrice('google', 'Google AI Ultra（20 TB 起）', 'USD', FX)).toBe(99.99);
    expect(subscriptionPrice('google', 'Google AI Ultra (30 TB)', 'USD', FX)).toBe(199.99);

    // google：JPY web 各方案独立列（官方定价 feed ALL_JP：¥725／¥2,900／¥14,500／¥32,000；同币种 web 优先于 app_store）
    expect(subscriptionPrice('google', 'Google AI Plus (2 TB)', 'JPY', FX)).toBe(725);
    expect(subscriptionPrice('google', 'Google AI Pro (5 TB)', 'JPY', FX)).toBe(2900);
    expect(subscriptionPrice('google', 'Google AI Ultra（20 TB 起）', 'JPY', FX)).toBe(14500);
    expect(subscriptionPrice('google', 'Google AI Ultra (30 TB)', 'JPY', FX)).toBe(32000);
  });
});

describe('apiCost：window 参数优先于 at', () => {
  it('window="peak" 时即使 at 是周六也用高峰价', () => {
    // 2026-12-19 是周六：按 at 判断本该是低谷，但服务给了 window="peak" 就直接用高峰价
    const at = new Date(Date.UTC(2026, 11, 19, 2, 0)); // 北京时间周六 10:00
    expect(at.getUTCDay()).toBe(6);
    const base = {
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at,
      currency: 'CNY' as Currency,
      fx: FX,
    };
    expect(apiCost({ ...base, window: 'peak' })).toEqual({ amount: 2, currency: 'CNY' }); // 高峰未命中 2 元
    expect(apiCost(base)).toEqual({ amount: 1, currency: 'CNY' }); // 不给 window 仍按 at 判成低谷 1 元
  });

  it('window="offpeak" 时即使 at 是工作日高峰时段也用低谷价', () => {
    // 2026-12-16 周三 10:00 北京：按 at 是高峰，但 window="offpeak"
    const at = new Date(Date.UTC(2026, 11, 16, 2, 0));
    const cost = apiCost({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      input: 1_000_000,
      cacheRead: 0,
      output: 0,
      at,
      window: 'offpeak',
      currency: 'CNY',
      fx: FX,
    });
    expect(cost).toEqual({ amount: 4.5, currency: 'CNY' }); // pro 低谷未命中 4.5 元
  });

  it('没有峰谷价的型号（Opus）给 window 也照常用 window "all"', () => {
    const at = new Date(Date.UTC(2026, 11, 19, 2, 0)); // 周六
    for (const window of ['peak', 'offpeak'] as const) {
      const cost = apiCost({
        provider: 'anthropic',
        model: 'opus',
        input: 1_000_000,
        cacheRead: 0,
        output: 1_000_000,
        at,
        window,
        currency: 'USD',
        fx: FX,
      });
      // Opus 5.5 唯一一档 all：输入 $4/M + 输出 $20/M = 24 USD
      expect(cost).toEqual({ amount: 24, currency: 'USD' });
    }
  });
});
