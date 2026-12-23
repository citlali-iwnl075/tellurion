// T8: 服务端每日用量行（UsageRow）→ UsageRecord 换算层的测试。
// 时间一律用 Date.UTC 构造，依赖的官方单价来自 data/prices。
import { describe, expect, it } from 'vitest';
import type { UsageRow } from '../../protocol/index';
import type { FxTable } from '@/lib/usage';
import { recordsFromRows } from '@/lib/usageRows';

/** 1 美元 = 7.2 人民币 = 32 新台币 = 150 日元（测试用固定汇率）。 */
const FX: FxTable = { TWD: 32, CNY: 7.2, USD: 1, JPY: 150 };

function providerOf(partnerId: string): string | null {
  if (partnerId === 'claude') return 'anthropic';
  if (partnerId === 'deepseek') return 'deepseek';
  if (partnerId === 'openai') return 'openai';
  return null;
}

function row(partial: Partial<UsageRow> & Pick<UsageRow, 'partnerId' | 'day'>): UsageRow {
  return {
    channelId: '',
    channelKind: 'team',
    model: 'claude-opus-5-5',
    billing: 'api',
    input: 0,
    output: 0,
    cacheRead: 0,
    runs: 1,
    ...partial,
  };
}

describe('recordsFromRows：input 与 cacheRead', () => {
  it('input 含 cacheRead 会正确扣掉', () => {
    const { records, unpriced } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', input: 1000, cacheRead: 400, output: null })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    const r = records[0];
    expect(r.input).toBe(600);
    expect(r.cacheRead).toBe(400);
    expect(r.output).toBe(0);
    expect(r.projectId).toBeNull();
    expect(r.day).toBe('2026-12-16');
    expect(r.partnerId).toBe('claude');
    // 600 × $4/M + 400 × $0.20/M = 0.0024 + 0.00008
    expect(r.valueUsd).toBeCloseTo(0.00248, 10);
    expect(unpriced).toBe(0);
  });

  it('cacheRead 比 input 大（脏资料）：record.input 是 0，不是负数', () => {
    const { records, unpriced } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', input: 100, cacheRead: 400, output: 0 })],
      providerOf,
      FX,
    );
    expect(records[0].input).toBe(0);
    expect(records[0].cacheRead).toBe(400);
    // Opus 5.5 缓存读取 $0.20/M：400 × 0.2 / 1e6
    expect(records[0].valueUsd).toBeCloseTo(0.00008, 10);
    expect(unpriced).toBe(0);
  });
});

describe('recordsFromRows：换算与计价', () => {
  it('Opus 5.5：1M 未命中输入 + 1M 缓存 + 1M 输出 = 24.2 USD', () => {
    // 输入行总数：input 含 cacheRead → 2,000,000 = 1,000,000 未命中 + 1,000,000 缓存
    const { records, unpriced } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', input: 2_000_000, cacheRead: 1_000_000, output: 1_000_000 })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    expect(records[0].input).toBe(1_000_000);
    expect(records[0].cacheRead).toBe(1_000_000);
    expect(records[0].output).toBe(1_000_000);
    // claude-opus-5-5：未命中 $4/M + 缓存 $0.20/M + 输出 $20/M = 4 + 0.2 + 20 = 24.2 USD
    expect(records[0].valueUsd).toBeCloseTo(24.2, 10);
    expect(unpriced).toBe(0);
  });

  it('DeepSeek 一行用低谷价（当天北京时间 03:00）', () => {
    // 2026-12-16 是周三；03:00 北京时间在低谷时段，所以用低谷价。
    // data/prices/deepseek.json 的 deepseek-flash CNY 低谷档：
    //   input_cache_hit 0.02 / input_cache_miss 1 / output 4（元 / 百万 Token）。
    // apiRate 先命中 CNY 档，apiCost 再按 fx 换算成 USD。
    // record：未命中输入 1M、缓存 0.5M、输出 0.2M
    //   = 1 × 1 + 0.5 × 0.02 + 0.2 × 4 = 1 + 0.01 + 0.8 = 1.81 CNY
    //   → 1.81 ÷ 7.2 USD
    const expected = 1.81 / 7.2;
    const { records, unpriced, estimated, estimatedRows, unpricedRows } = recordsFromRows(
      [row({ partnerId: 'deepseek', day: '2026-12-16', model: 'deepseek-flash', input: 1_500_000, cacheRead: 500_000, output: 200_000 })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    expect(records[0].input).toBe(1_000_000);
    expect(records[0].cacheRead).toBe(500_000);
    expect(records[0].output).toBe(200_000);
    expect(records[0].valueUsd).toBeCloseTo(expected, 10);
    expect(unpriced).toBe(0);
    // 没有 window 键的 DeepSeek 行按低谷估算，计入 estimated
    expect(estimated).toBe(1);
    expect(estimatedRows).toEqual([{ day: '2026-12-16', partnerId: 'deepseek' }]);
    expect(unpricedRows).toEqual([]);
  });
});

describe('recordsFromRows：跳过、算不出价格与零值', () => {
  it('三个都 null 的行被跳过，records 长度少 1、unpriced 不变', () => {
    const rows = [
      row({ partnerId: 'claude', day: '2026-12-16', input: 1000, cacheRead: 0, output: 100 }),
      row({ partnerId: 'claude', day: '2026-12-17', input: null, output: null, cacheRead: null }),
    ];
    const { records, unpriced, unpricedRows, estimatedRows } = recordsFromRows(rows, providerOf, FX);
    expect(records).toHaveLength(1);
    expect(records[0].day).toBe('2026-12-16');
    expect(unpriced).toBe(0);
    expect(unpricedRows).toEqual([]);
    expect(estimatedRows).toEqual([]);
  });

  it('未知模型、model null、providerOf 回 null、pending：valueUsd 0，unpriced 各 +1，unpricedRows 内容正确', () => {
    const rows = [
      row({ partnerId: 'claude', day: '2026-12-16', model: 'no-such-model', input: 1_000_000, cacheRead: 0, output: 0 }),
      row({ partnerId: 'claude', day: '2026-12-17', model: null, input: 1_000_000, cacheRead: 0, output: 0 }),
      row({ partnerId: 'mystery', day: '2026-12-18', model: 'claude-opus-5-5', input: 1_000_000, cacheRead: 0, output: 0 }),
      row({ partnerId: 'openai', day: '2026-12-19', model: 'gpt-6.3-mini', input: 1_000_000, cacheRead: 0, output: 0 }),
    ];
    const { records, unpriced, unpricedRows, estimated, estimatedRows } = recordsFromRows(rows, providerOf, FX);
    expect(records).toHaveLength(4);
    for (const r of records) expect(r.valueUsd).toBe(0);
    expect(records[0].input).toBe(1_000_000);
    expect(unpriced).toBe(4);
    expect(unpriced).toBe(unpricedRows.length);
    expect(unpricedRows).toEqual([
      { day: '2026-12-16', partnerId: 'claude' },
      { day: '2026-12-17', partnerId: 'claude' },
      { day: '2026-12-18', partnerId: 'mystery' },
      { day: '2026-12-19', partnerId: 'openai' },
    ]);
    expect(estimated).toBe(0);
    expect(estimatedRows).toEqual([]);
  });

  it('全 0 的行：保留、valueUsd 0、unpriced 不加（即使模型未知）', () => {
    const { records, unpriced } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', model: 'no-such-model', input: 0, output: 0, cacheRead: 0 })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    expect(records[0].input).toBe(0);
    expect(records[0].output).toBe(0);
    expect(records[0].cacheRead).toBe(0);
    expect(records[0].valueUsd).toBe(0);
    expect(unpriced).toBe(0);
  });

  it('null 的 output / cacheRead 当 0 处理', () => {
    const { records } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', input: 1_000_000, cacheRead: null, output: null })],
      providerOf,
      FX,
    );
    expect(records[0].cacheRead).toBe(0);
    expect(records[0].output).toBe(0);
    expect(records[0].valueUsd).toBeCloseTo(4, 10);
  });
});

describe('recordsFromRows：不合并、保序', () => {
  it('一行进一行出，顺序不变，相同伙伴/日期/模型也不合并', () => {
    const rows = [
      row({ partnerId: 'claude', day: '2026-12-16', input: 1_000_000, cacheRead: 0, output: 0 }),
      row({ partnerId: 'claude', day: '2026-12-16', input: 2_000_000, cacheRead: 0, output: 0 }),
      row({ partnerId: 'deepseek', day: '2026-12-15', model: 'deepseek-flash', input: 1_000_000, cacheRead: 0, output: 0 }),
    ];
    const { records, unpriced } = recordsFromRows(rows, providerOf, FX);
    expect(records).toHaveLength(3);
    expect(records.map((r) => [r.partnerId, r.day, r.input])).toEqual([
      ['claude', '2026-12-16', 1_000_000],
      ['claude', '2026-12-16', 2_000_000],
      ['deepseek', '2026-12-15', 1_000_000],
    ]);
    expect(records.every((r) => r.projectId === null)).toBe(true);
    expect(unpriced).toBe(0);
  });
});

describe('recordsFromRows：teamId、window 与 estimated', () => {
  it('teamId 变成 projectId；没有 teamId 键或为 null 时 projectId 是 null', () => {
    const rows = [
      row({ partnerId: 'claude', day: '2026-12-16', teamId: 'team-1', input: 1000 }),
      row({ partnerId: 'claude', day: '2026-12-16', teamId: null, input: 1000 }),
      row({ partnerId: 'claude', day: '2026-12-16', input: 1000 }),
    ];
    const { records } = recordsFromRows(rows, providerOf, FX);
    expect(records.map((r) => r.projectId)).toEqual(['team-1', null, null]);
  });

  it('DeepSeek window="peak" 用高峰价（即使日期是周六）', () => {
    // deepseek-flash CNY 高峰档：input_cache_hit 0.04 / input_cache_miss 2 / output 8（元 / 百万）
    // record：未命中 1M、缓存 0.5M、输出 0.2M
    //   = 1 × 2 + 0.5 × 0.04 + 0.2 × 8 = 2 + 0.02 + 1.6 = 3.62 CNY → 3.62 ÷ 7.2 USD
    const expected = 3.62 / 7.2;
    const { records, unpriced, estimated, estimatedRows } = recordsFromRows(
      [row({ partnerId: 'deepseek', day: '2026-12-19', model: 'deepseek-flash', window: 'peak', input: 1_500_000, cacheRead: 500_000, output: 200_000 })],
      providerOf,
      FX,
    );
    expect(records[0].input).toBe(1_000_000);
    expect(records[0].cacheRead).toBe(500_000);
    expect(records[0].output).toBe(200_000);
    expect(records[0].valueUsd).toBeCloseTo(expected, 10);
    expect(unpriced).toBe(0);
    expect(estimated).toBe(0);
    expect(estimatedRows).toEqual([]);
  });

  it('DeepSeek window="offpeak" 用低谷价，不算 estimated', () => {
    // 2026-12-16 周三：没有 window 时按 at 会是高峰，但这里 window="offpeak"
    // deepseek-flash CNY 低谷：0.02 / 1 / 4 → 1M 未命中 = 1 CNY → 1 ÷ 7.2 USD
    const { records, estimated, estimatedRows } = recordsFromRows(
      [row({ partnerId: 'deepseek', day: '2026-12-16', model: 'deepseek-flash', window: 'offpeak', input: 1_000_000, cacheRead: 0, output: 0 })],
      providerOf,
      FX,
    );
    expect(records[0].valueUsd).toBeCloseTo(1 / 7.2, 10);
    expect(estimated).toBe(0);
    expect(estimatedRows).toEqual([]);
  });

  it('DeepSeek window=null 用低谷价且 estimated+1、出现在 estimatedRows', () => {
    const { records, unpricedRows, estimated, estimatedRows } = recordsFromRows(
      [row({ partnerId: 'deepseek', day: '2026-12-16', model: 'deepseek-flash', window: null, input: 1_000_000, cacheRead: 0, output: 0 })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    expect(records[0].valueUsd).toBeCloseTo(1 / 7.2, 10);
    expect(unpricedRows).toEqual([]);
    expect(estimated).toBe(1);
    expect(estimated).toBe(estimatedRows.length);
    expect(estimatedRows).toEqual([{ day: '2026-12-16', partnerId: 'deepseek' }]);
  });

  it('DeepSeek 缺 window 但 token 全 0 的行不算 estimated', () => {
    const { records, estimated, estimatedRows } = recordsFromRows(
      [row({ partnerId: 'deepseek', day: '2026-12-16', model: 'deepseek-flash', window: null, input: 0, cacheRead: 0, output: 0 })],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(1);
    expect(records[0].valueUsd).toBe(0);
    expect(estimated).toBe(0);
    expect(estimatedRows).toEqual([]);
  });

  it('非 DeepSeek 的 window null 不算 estimated', () => {
    const { records, estimated, estimatedRows } = recordsFromRows(
      [
        row({ partnerId: 'claude', day: '2026-12-16', model: 'claude-opus-5-5', window: null, input: 1_000_000 }),
        row({ partnerId: 'openai', day: '2026-12-16', model: 'gpt-6.3-astra', window: null, input: 1_000_000 }),
      ],
      providerOf,
      FX,
    );
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.valueUsd > 0)).toBe(true);
    expect(estimated).toBe(0);
    expect(estimatedRows).toEqual([]);
  });

  it('estimatedRows 只收 DeepSeek 缺 window 的行，按原顺序记录 day 与 partnerId', () => {
    const rows = [
      row({ partnerId: 'deepseek', day: '2026-12-16', model: 'deepseek-flash', input: 1_000_000 }),
      row({ partnerId: 'claude', day: '2026-12-16', input: 1_000_000 }),
      row({ partnerId: 'deepseek', day: '2026-12-17', model: 'deepseek-flash', window: 'peak', input: 1_000_000 }),
      row({ partnerId: 'deepseek', day: '2026-12-18', model: 'deepseek-flash', window: null, input: 0, output: 1_000 }),
    ];
    const { records, estimated, estimatedRows } = recordsFromRows(rows, providerOf, FX);
    expect(records).toHaveLength(4);
    expect(estimated).toBe(2);
    expect(estimatedRows).toEqual([
      { day: '2026-12-16', partnerId: 'deepseek' },
      { day: '2026-12-18', partnerId: 'deepseek' },
    ]);
  });
});

describe('recordsFromRows：服务记下的品牌', () => {
  it('行里带 provider 就用它：伙伴删掉或改品牌后，旧账照原品牌算', () => {
    const { records, unpriced } = recordsFromRows(
      [row({ partnerId: 'custom-gone', provider: 'anthropic', day: '2026-12-16', input: 1000, cacheRead: 0, output: null })],
      providerOf,
      FX,
    );
    // providerOf 已经不认识 custom-gone，仍按 Opus 5.5 的 $4/M 计价。
    expect(records[0].valueUsd).toBeCloseTo(0.004, 10);
    expect(unpriced).toBe(0);
  });
});

describe('recordsFromRows：projectId 从 channelId 来', () => {
  it('团队频道与单聊各有自己的 projectId，不再合并成同一个 teamId', () => {
    const { records } = recordsFromRows(
      [
        row({ partnerId: 'claude', day: '2026-12-16', teamId: 'home', channelId: 'general', channelKind: 'team', input: 1000 }),
        row({ partnerId: 'claude', day: '2026-12-16', teamId: 'home', channelId: 'd-home-claude', channelKind: 'direct', input: 2000 }),
      ],
      providerOf,
      FX,
    );
    expect(records.map((r) => r.projectId)).toEqual(['general', 'd-home-claude']);
  });

  it('旧资料没有 channelId 时退回 teamId', () => {
    const { records } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', teamId: 'home', input: 1000 })],
      providerOf,
      FX,
    );
    expect(records[0].projectId).toBe('home');
  });

  it('channelId 与 teamId 都没有时为 null', () => {
    const { records } = recordsFromRows(
      [row({ partnerId: 'claude', day: '2026-12-16', input: 1000 })],
      providerOf,
      FX,
    );
    expect(records[0].projectId).toBeNull();
  });

  it('S267：保留 teamId / channelId / channelKind，给按工作文件夹归并用', () => {
    const { records } = recordsFromRows(
      [
        row({ partnerId: 'claude', day: '2026-12-16', teamId: 'home', channelId: 'general', channelKind: 'team', input: 1000 }),
        row({ partnerId: 'claude', day: '2026-12-16', teamId: 'home', channelId: 'd-home-claude', channelKind: 'direct', input: 2000 }),
      ],
      providerOf,
      FX,
    );
    expect(records.map((r) => [r.teamId, r.channelId, r.channelKind])).toEqual([
      ['home', 'general', 'team'],
      ['home', 'd-home-claude', 'direct'],
    ]);
  });
});
