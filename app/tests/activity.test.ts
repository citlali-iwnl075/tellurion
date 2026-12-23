import { describe, expect, it } from 'vitest';
import { failureReason, stepKey } from '@/lib/activity';
import zhCN from '@/i18n/locales/zh-CN';

const failed = (last: string) => ({ phase: 'failed', runId: 'r1', steps: ['provider.request', last] }) as never;

describe('失败原因说成白话', () => {
  it('Claude 回报不支持 ultracode 时，给出能照做的提示', () => {
    expect(failureReason(failed('provider.ultracodeUnavailable'))).toBe('ultracodeUnavailable');
    expect(stepKey('provider.ultracodeUnavailable')).toBe('parallel.step.ultracodeUnavailable');
    expect(zhCN['parallel.why.ultracodeUnavailable']).toMatch(/max/);
  });

  it('不认得的步骤不当成原因', () => {
    expect(failureReason(failed('provider.somethingNew'))).toBeNull();
    expect(failureReason(null)).toBeNull();
  });
});
