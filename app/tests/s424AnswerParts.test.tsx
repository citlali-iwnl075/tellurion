// S424: 【提问】/【提交】 blocks never show as raw markup in the parallel view or the home previews.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { answerParts } from '@/lib/shareCard';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const ASK = '【提问】要不要放首页卡片？\n- 要\n- 先不做【/提问】';
let svc: MemoryService;
beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 22, 11, 30).getTime());
  svc.teamActivities.clear();
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

it('answerParts leaves private threads and old imports as typed', () => {
  expect(answerParts({ text: `排好了\n\n${ASK}` }, true)).toMatchObject({ body: '排好了', questions: 1, submissions: 0 });
  expect(answerParts({ text: ASK }, false)).toMatchObject({ body: ASK, questions: 0 });
  expect(answerParts({ text: ASK, imported: true } as never, true)).toMatchObject({ body: ASK, questions: 0 });
});

describe('on screen', () => {
  const say = (text: string) => act(() => {
    svc.writeMessage('tellurion', `q-${text.length}`, text, 'desktop', { id: 'claude', name: 'Claude' });
  });

  it('the parallel column shows a hint that opens the question', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    const claude = await waitFor(() => screen.getByRole('region', { name: 'Claude' }));
    say(`两版都排好了\n\n${ASK}`);
    await within(claude).findByText('两版都排好了');
    expect(claude.textContent).not.toContain('【提问】');
    fireEvent.click(within(claude).getAllByRole('button', { name: '向你提了一个问题' }).at(-1)!);
    await waitFor(() => expect(document.querySelector('.pv-col')).toBeNull());
  });

  it('the home preview says it asked something', async () => {
    say(ASK);
    render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
    await waitFor(() => expect(document.body.textContent).toContain('Claude：向你提了一个问题'));
    expect(document.body.textContent).not.toContain('【提问】');
  });
});
