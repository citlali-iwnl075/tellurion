// S468: pretend connection states and one report for design review and tests. Nothing is contacted.
import type { PartnerHealthBridge, PartnerHealthRow, PartnerReport } from '../../../shared/notify/partnerHealth';

const rows: PartnerHealthRow[] = [
  { partnerId: 'claude', name: 'Claude', state: 'ok', evidence: 'reply' },
  { partnerId: 'codex', name: 'Codex', state: 'exhausted', evidence: 'quota' },
  { partnerId: 'gemini', name: 'Gemini', state: 'signedOut', evidence: 'login' },
  { partnerId: 'deepseek', name: 'DeepSeek', state: 'unknown', evidence: 'none' },
];
export const demoReports: Record<string, PartnerReport> = {
  finished: { id: 'demo-finished', at: 0, text: 'Claude 做完了「官网改版」的首页文案。', items: [{ partnerId: 'claude', name: 'Claude', kind: 'finished', state: 'ok', channelId: 'demo' }] },
  trouble: {
    id: 'demo-trouble', at: 0, text: 'Gemini 没登录，暂时收不到工作。\nCodex 的额度用完了。',
    items: [
      { partnerId: 'gemini', name: 'Gemini', kind: 'worse', state: 'signedOut' },
      { partnerId: 'codex', name: 'Codex', kind: 'worse', state: 'exhausted' },
    ],
  },
};
export function createDemoPartnerHealth(what: string): PartnerHealthBridge {
  return {
    check: async () => ({ checkedAt: Date.now(), rows }),
    onChange: () => () => {},
    onReport: cb => {
      const report = demoReports[what];
      const timer = report ? setTimeout(() => cb(report), 50) : undefined;
      return () => clearTimeout(timer);
    },
  };
}
