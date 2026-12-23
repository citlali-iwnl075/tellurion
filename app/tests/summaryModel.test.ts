import { describe, expect, it } from 'vitest';
import type { Collaboration, SummaryRow } from '../../protocol/index';
import { asksOf } from '@/lib/collaboration';
import {
  summaryLead,
  summaryFailureKey,
  parseSummary,
  isSummaryCollapsible,
  summaryLineCount,
  summaryCollapsedLines,
  summaryForMessage,
  latestUnreadSummary,
  unreadSummaryCount,
  inferSummaryFailure,
  visibleSummary,
  summaryAskCount,
  summaryPreview,
} from '@/lib/summary';
import { defaultSummaryPartner, isSummaryRedo } from '@/screens/team/SummaryStart';

const row = (over: Partial<SummaryRow> = {}): SummaryRow => ({
  roundId: 'r1',
  version: 1,
  body: '## 结论\n先做总结卡\n\n## 还没决定的事\n无\n\n## 下一步\n接抽屉',
  messageId: 'm-1',
  authorPartnerId: 'codex',
  createdAt: 1000,
  readAt: null,
  rangeStartSeq: 1,
  rangeEndSeq: 10,
  ...over,
});

const collaboration = (over: Partial<Collaboration> = {}): Collaboration =>
  ({
    seq: 1,
    questions: [],
    board: [],
    nextTask: null,
    submissions: [],
    cards: [],
    approvals: [],
    summaries: [row()],
    unreadSummaries: 1,
    ...over,
  }) as Collaboration;

describe('S103 summary body parsing', () => {
  it('splits the three fixed sections', () => {
    const p = parseSummary(row().body);
    expect(p.hasSections).toBe(true);
    expect(p.sections.map((s) => [s.key, s.body])).toEqual([
      ['conclusion', '先做总结卡'],
      ['undecided', '无'],
      ['next', '接抽屉'],
    ]);
  });

  it('tolerates # to ####, surround whitespace and colon variants', () => {
    const body = '  # 结论  \nA\n\n  #### 还没决定的事：B\n\n###   下一步 : C';
    const p = parseSummary(body);
    expect(p.hasSections).toBe(true);
    expect(p.sections.map((s) => [s.key, s.body])).toEqual([
      ['conclusion', 'A'],
      ['undecided', 'B'],
      ['next', 'C'],
    ]);
  });

  it('accepts traditional titles and content on the heading line', () => {
    const p = parseSummary('## 結論：先做 A\n## 還沒決定的事：B\n## 下一步：C');
    expect(p.sections.map((s) => [s.key, s.body])).toEqual([
      ['conclusion', '先做 A'],
      ['undecided', 'B'],
      ['next', 'C'],
    ]);
  });

  it('falls back to one Markdown block when no heading is recognised', () => {
    const body = '第一段总结。\n第二行。';
    const p = parseSummary(body);
    expect(p.hasSections).toBe(false);
    expect(p.sections).toEqual([]);
    expect(p.preamble).toBe(body);
  });

  it('keeps a preamble before the first heading and ignores repeated titles', () => {
    const p = parseSummary('开场一句\n## 结论\nA\n## 结论\n重复的内容\n## 下一步\nC');
    expect(p.preamble).toBe('开场一句');
    expect(p.sections.map((s) => [s.key, s.body])).toEqual([
      ['conclusion', 'A'],
      ['next', 'C'],
    ]);
  });
});

describe('S103 summary collapse threshold and lead text', () => {
  it('counts non-empty lines and collapses only when the whole body is longer than 4 lines', () => {
    expect(summaryLineCount('a\nb\nc\nd')).toBe(4);
    expect(isSummaryCollapsible('a\nb\nc\nd')).toBe(false);
    expect(isSummaryCollapsible('a\nb\nc\nd\ne')).toBe(true);
    expect(isSummaryCollapsible('## 结论\n一\n\n二\n\n三')).toBe(false);
    expect(isSummaryCollapsible('## 结论\n一\n\n二\n\n三\n\n四')).toBe(true);
  });

  it('collapsed preview takes the first lines of the conclusion section', () => {
    expect(summaryCollapsedLines('## 结论\n第一行\n第二行\n第三行\n\n## 下一步\nX', 2)).toEqual(['第一行', '第二行']);
    expect(summaryCollapsedLines('无小标题一行\n二行\n三行\n四行\n五行', 2)).toEqual(['无小标题一行', '二行']);
  });

  it('lead is the first conclusion line, skipping a lone 「无」, else the first body line', () => {
    expect(summaryLead(row().body)).toBe('先做总结卡');
    expect(summaryLead('## 结论\n无\n\n## 还没决定的事\n配色待定')).toBe('配色待定');
    expect(summaryLead('没有标题的总结第一行\n第二行')).toBe('没有标题的总结第一行');
  });

  it('lead strips Markdown decorations and truncates at 40 characters', () => {
    expect(summaryLead('## 结论\n- **重点**：先做 `A`\n')).toBe('重点：先做 A');
    const long = '一'.repeat(60);
    expect(summaryLead(`## 结论\n${long}`)).toBe(`${'一'.repeat(40)}…`);
  });
});

describe('S103 summary failure reasons', () => {
  it('maps all four failure_reason values to plain-language keys, unknown to generic', () => {
    expect(summaryFailureKey('provider_failed')).toBe('summary.fail.provider_failed');
    expect(summaryFailureKey('interrupted')).toBe('summary.fail.interrupted');
    expect(summaryFailureKey('partner_removed_from_team')).toBe('summary.fail.partner_removed_from_team');
    expect(summaryFailureKey('partner_forgotten')).toBe('summary.fail.partner_forgotten');
    expect(summaryFailureKey('something_else')).toBe('summary.fail.generic');
    expect(summaryFailureKey(null)).toBe('summary.fail.generic');
  });

  it('infers the reason from the lane state and visible clues', () => {
    expect(inferSummaryFailure({ phase: 'running', partnerInTeam: true })).toBeNull();
    expect(inferSummaryFailure({ phase: 'failed', partnerInTeam: true, steps: ['provider.request', 'provider.failed'] })).toBe('provider_failed');
    expect(inferSummaryFailure({ phase: 'failed', partnerInTeam: true, steps: ['provider.interrupted'] })).toBe('interrupted');
    expect(inferSummaryFailure({ phase: 'interrupted', partnerInTeam: true })).toBe('interrupted');
    expect(inferSummaryFailure({ phase: 'interrupted', partnerInTeam: false })).toBe('partner_removed_from_team');
    expect(inferSummaryFailure({ phase: 'failed', partnerInTeam: true, forgottenSinceStart: true })).toBe('partner_forgotten');
    expect(inferSummaryFailure({ phase: 'interrupted', partnerInTeam: true, forgottenSinceStart: true })).toBe('partner_forgotten');
  });
});

describe('S103 summary rows and unread asks', () => {
  it('visibleSummary / latestUnreadSummary ignore rows without a messageId and read rows', () => {
    expect(visibleSummary(row({ messageId: null }))).toBe(false);
    expect(visibleSummary(row())).toBe(true);
    const read = row({ roundId: 'r2', messageId: 'm-2', readAt: 5000 });
    const unread = row({ roundId: 'r3', messageId: 'm-3', readAt: null });
    const hidden = row({ roundId: 'r4', messageId: null, readAt: null });
    expect(latestUnreadSummary([read, hidden, unread])?.roundId).toBe('r3');
    expect(latestUnreadSummary([read, hidden])).toBeNull();
    expect(latestUnreadSummary(undefined)).toBeNull();
  });

  it('summaryForMessage matches by messageId', () => {
    const rows = [row({ roundId: 'r1', messageId: 'm-1' }), row({ roundId: 'r2', messageId: 'm-2' })];
    expect(summaryForMessage(rows, 'm-2')?.roundId).toBe('r2');
    expect(summaryForMessage(rows, 'm-x')).toBeNull();
  });

  it('unreadSummaryCount tolerates an older service without the field', () => {
    expect(unreadSummaryCount({ unreadSummaries: 3 })).toBe(3);
    expect(unreadSummaryCount({})).toBe(0);
    expect(unreadSummaryCount(null)).toBe(0);
    expect(unreadSummaryCount({ unreadSummaries: -2 })).toBe(0);
  });

  it('asksOf adds one summary ask per channel (latest unread) and nothing on an old service', () => {
    const older = row({ roundId: 'r1', messageId: 'm-1', body: '## 结论\n旧的结论' });
    const newest = row({ roundId: 'r2', version: 2, messageId: 'm-2', body: '## 结论\n新的结论\n\n## 下一步\n跑测试' });
    const asks = asksOf('tellurion', collaboration({ summaries: [newest, older], unreadSummaries: 2 }));
    expect(asks).toHaveLength(1);
    const a = asks[0]!;
    expect(a.kind).toBe('summary');
    if (a.kind !== 'summary') throw new Error('expected summary ask');
    expect(a.channelId).toBe('tellurion');
    expect(a.item.id).toBe('m-2');
    expect(a.item.roundId).toBe('r2');
    expect(a.text).toBe('新的结论');

    // zero unread → no entry, even though a stale row is present
    expect(asksOf('tellurion', collaboration({ unreadSummaries: 0 }))).toHaveLength(0);
    // old service: no unreadSummaries / no summaries field at all → no crash, no summary ask
    const old: Partial<Collaboration> = { ...collaboration() };
    delete old.unreadSummaries;
    delete old.summaries;
    expect(asksOf('tellurion', old as Collaboration)).toHaveLength(0);
    // summaries exist but unreadSummaries missing → treated as 0
    expect(asksOf('tellurion', collaboration({ unreadSummaries: undefined as unknown as number }))).toHaveLength(0);
  });

  it('asksOf lists approvals first, then questions, then the summary', () => {
    const c = collaboration({
      approvals: [{ id: 'a1', partnerId: 'claude' } as never],
      questions: [{ id: 'q1', partnerId: 'claude' } as never],
      unreadSummaries: 1,
    });
    expect(asksOf('tellurion', c).map((a) => a.kind)).toEqual(['approval', 'question', 'summary']);
  });
});

describe('S103 summary start helpers', () => {
  const m = (authorId: string, channelSeq: number, kind?: 'summary' | 'summary_request') =>
    ({ id: `m-${channelSeq}`, authorId, channelSeq, kind, text: '' }) as never;

  it('default partner is the member who spoke last, else the first member', () => {
    const members = [{ id: 'claude' }, { id: 'codex' }, { id: 'gemini' }] as never[];
    expect(defaultSummaryPartner(members, [m('claude', 1), m('gemini', 2), m('owner', 3), m('gemini', 4, 'summary')])).toBe('gemini');
    expect(defaultSummaryPartner(members, [m('owner', 1), m('system', 2)])).toBe('claude');
    expect(defaultSummaryPartner([], [m('claude', 1)])).toBe('');
  });

  it('redo is true only when the newest summary already covers the newest message', () => {
    const msgs = [m('claude', 1), m('claude', 10)];
    expect(isSummaryRedo(msgs, [{ rangeEndSeq: 10 }])).toBe(true);
    expect(isSummaryRedo(msgs, [{ rangeEndSeq: 9 }])).toBe(false);
    expect(isSummaryRedo(msgs, [])).toBe(false);
    expect(isSummaryRedo(msgs, null)).toBe(false);
    expect(isSummaryRedo([], [{ rangeEndSeq: 10 }])).toBe(false);
  });
});

describe('S103b summary numbers and preview', () => {
  it('summaryAskCount folds any number of unread summaries into ONE item (and missing field → 0)', () => {
    expect(summaryAskCount({ unreadSummaries: 0 })).toBe(0);
    expect(summaryAskCount({ unreadSummaries: 1 })).toBe(1);
    expect(summaryAskCount({ unreadSummaries: 2 })).toBe(1);
    expect(summaryAskCount({ unreadSummaries: 99 })).toBe(1);
    expect(summaryAskCount({})).toBe(0);
    expect(summaryAskCount(null)).toBe(0);
    expect(summaryAskCount(undefined)).toBe(0);
  });

  it('asksOf and the drawer tab agree: 1 approval + 1 question + 2 unread rows = 3 items', () => {
    const c = collaboration({
      approvals: [{ id: 'a1', partnerId: 'claude' } as never],
      questions: [{ id: 'q1', partnerId: 'claude' } as never],
      unreadSummaries: 2,
      summaries: [
        row({ roundId: 'r2', messageId: 'm-2', body: '## 结论\n新结论' }),
        row({ roundId: 'r1', messageId: 'm-1', body: '## 结论\n旧结论' }),
      ],
    });
    const tabCount = c.approvals.length + c.questions.length + summaryAskCount(c);
    expect(tabCount).toBe(3);
    expect(asksOf('tellurion', c)).toHaveLength(3);
  });

  it('summaryPreview puts a full-width colon after each section title and flattens multi-line bodies', () => {
    expect(summaryPreview('## 结论\n先合入 S96\n再做 S103\n\n## 还没决定的事\n无\n\n## 下一步\n跑测试')).toBe(
      '结论：先合入 S96 再做 S103 还没决定的事：无 下一步：跑测试',
    );
  });

  it('summaryPreview accepts traditional headings and localized titles', () => {
    expect(summaryPreview('## 結論\n先做卡片', { conclusion: 'Conclusion', undecided: 'Open', next: 'Next' })).toBe(
      'Conclusion：先做卡片',
    );
  });

  it('summaryPreview returns the flattened body when there are no section headings', () => {
    expect(summaryPreview('- 第一点\n- 第二点')).toBe('第一点 第二点');
    expect(summaryPreview('')).toBe('');
    expect(summaryPreview(null)).toBe('');
  });

  it('summaryPreview skips a preamble-free body but keeps a preamble before the first heading', () => {
    expect(summaryPreview('开场白\n## 结论\n先做卡片')).toBe('开场白 结论：先做卡片');
  });
});
